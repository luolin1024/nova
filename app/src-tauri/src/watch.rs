//! 文件监听：递归监听 + 300ms 防抖，发 `vault-fs-changed { root }`。
//! 同一监听器是文件触发（automation.rs `file.changed`）的唯一入口：回填的路径已过
//! 监听器同款压制（is_self_write / 删除中子树 / `.nova` / 临时文件），不另挂 watcher。
//! 同一线程族还跑定时触发心跳（schedule_trigger，15s 一次），随监听器生命周期启停。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, RecursiveMode, Watcher};

use crate::automation;
use crate::notes;
use crate::state::App;
use crate::util::{rel_path, Res};


const DEBOUNCE: Duration = Duration::from_millis(300);
const SCHED_TICK: Duration = Duration::from_secs(15);
pub struct Watch {
    /// 丢弃即停止监听：回调里的发送端随之释放，防抖线程退出
    _watcher: notify::RecommendedWatcher,
    _thread: JoinHandle<()>,
    /// 定时触发心跳线程（随 Drop 置停止位，线程 1s 内退出）
    _sched: Option<JoinHandle<()>>,
    sched_stop: Arc<AtomicBool>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.sched_stop.store(true, Ordering::SeqCst);
    }
}

/// 切换到 `root` 的监听（先起新的，再停掉上一个库的）；监听失败不阻断打开
pub fn switch(app: &App, root: &str) {
    let watch = match start(app, root) {
        Ok(watch) => Some(watch),
        Err(e) => {
            tracing::warn!("watch: {e}");
            None
        }
    };
    app.set_watcher(watch);
}

fn start(app: &App, root: &str) -> Res<Watch> {
    let (tx, rx) = channel::<Vec<String>>();
    let state = app.clone();
    let nova_dir = Path::new(root).join(".nova");
    let root_path = PathBuf::from(root);
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let paths: Vec<String> = match res {
            // 监听器自身出错（目录暂时不可用等）：按「有变化」处理，交给同步去核实
            Err(_) => Vec::new(),
            // 索引库 `.nova/` 的写入与自身写盘的回环事件都忽略（含 `write_atomic` 的临时文件）
            Ok(ev) => ev
                .paths
                .iter()
                .filter(|p| {
                    !state.is_self_write(p) && !state.in_deleting_subtree(p) && !p.starts_with(&nova_dir) && !notes::is_temp_file(p)
                })
                .map(|p| rel_path(&root_path, p))
                .filter(|p| !p.is_empty())
                .collect(),
        };
        let _ = tx.send(paths);
    })
    .map_err(|e| format!("无法监听文件夹：{e}"))?;
    watcher.watch(Path::new(root), RecursiveMode::Recursive).map_err(|e| format!("无法监听文件夹：{e}"))?;
    let emitter = app.clone();
    let key = root.to_string();
    let thread = std::thread::Builder::new()
        .name("nova-watch".into())
        .spawn(move || debounce_loop(rx, emitter, key))
        .map_err(|e| format!("无法启动监听线程：{e}"))?;
    // 定时触发心跳：随 Watch 生命周期（切库/关库即停）。起不来只降级（无定时触发），不影响监听
    let sched_stop = Arc::new(AtomicBool::new(false));
    let flag = sched_stop.clone();
    let sched_app = app.clone();
    let sched_root = root.to_string();
    let sched = std::thread::Builder::new().name("nova-sched".into()).spawn(move || {
        let mut last = Instant::now();
        while !flag.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_secs(1));
            if last.elapsed() >= SCHED_TICK {
                last = Instant::now();
                automation::scheduler_fire(&sched_app, &sched_root, crate::util::now_secs());
            }
        }
    });
    let sched = match sched {
        Ok(handle) => Some(handle),
        Err(e) => {
            tracing::warn!("sched thread: {e}");
            None
        }
    };
    // T-130①：启动错过扫描（随 Watch 建立一次）：库根打开即查过期定时任务，发提示卡交用户决定
    // （补跑一次 / 跳过）；待决期间调度心跳不自动补跑。失败只记日志，不影响监听。
    automation::catchup_scan(&app, &root);
    Ok(Watch { _watcher: watcher, _thread: thread, _sched: sched, sched_stop })
}

/// 防抖：首个事件之后 300ms 内的事件合并，到期发一次。窗口从首个事件算起，事件风暴下也不会一直推迟。
/// 路径批次随防抖合并（去重交给 automation::on_fs_batch），文件触发一批次一事件。
fn debounce_loop(rx: Receiver<Vec<String>>, app: App, root: String) {
    loop {
        let mut batch = match rx.recv() {
            Ok(paths) => paths,
            Err(_) => return,
        };
        let deadline = Instant::now() + DEBOUNCE;
        loop {
            match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(more) => batch.extend(more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        app.emit_fs_changed(&root);
        // 文件触发（路径已在监听器回调里压制成库内相对路径；空批次在 on_fs_batch 内跳过）
        automation::on_fs_batch(&app, &root, &batch);
    }
}
