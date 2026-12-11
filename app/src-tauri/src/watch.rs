//! 文件监听：递归监听 + 300ms 防抖，发 `vault-fs-changed { root }`。

use std::path::Path;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, RecursiveMode, Watcher};

use crate::notes;
use crate::state::App;
use crate::util::Res;

const DEBOUNCE: Duration = Duration::from_millis(300);

pub struct Watch {
    /// 丢弃即停止监听：回调里的发送端随之释放，防抖线程退出
    _watcher: notify::RecommendedWatcher,
    _thread: JoinHandle<()>,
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
    let (tx, rx) = channel::<()>();
    let state = app.clone();
    let nova_dir = Path::new(root).join(".nova");
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let relevant = match res {
            // 监听器自身出错（目录暂时不可用等）：按「有变化」处理，交给同步去核实
            Err(_) => true,
            // 索引库 `.nova/` 的写入与自身写盘的回环事件都忽略（含 `write_atomic` 的临时文件）
            Ok(ev) => ev.paths.iter().any(|p| {
                !state.is_self_write(p) && !state.in_deleting_subtree(p) && !p.starts_with(&nova_dir) && !notes::is_temp_file(p)
            }),
        };
        if relevant {
            let _ = tx.send(());
        }
    })
    .map_err(|e| format!("无法监听文件夹：{e}"))?;
    watcher.watch(Path::new(root), RecursiveMode::Recursive).map_err(|e| format!("无法监听文件夹：{e}"))?;
    let emitter = app.clone();
    let key = root.to_string();
    let thread = std::thread::Builder::new()
        .name("nova-watch".into())
        .spawn(move || debounce_loop(rx, emitter, key))
        .map_err(|e| format!("无法启动监听线程：{e}"))?;
    Ok(Watch { _watcher: watcher, _thread: thread })
}

/// 防抖：首个事件之后 300ms 内的事件合并，到期发一次。窗口从首个事件算起，事件风暴下也不会一直推迟。
fn debounce_loop(rx: Receiver<()>, app: App, root: String) {
    loop {
        if rx.recv().is_err() {
            return;
        }
        let deadline = Instant::now() + DEBOUNCE;
        loop {
            match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        app.emit_fs_changed(&root);
    }
}
