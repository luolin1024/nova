//! 落盘日志（S14 / `06` §12）：tracing 写 `$NOVA_HOME/logs/`，按天滚动，保留 14 份（简单轮转）。
//! 日志只含时间、级别、位置（源码文件:行号）与事件结果——不含笔记正文、查询词与密钥。
//!
//! 清单备注（02b-arch-sec-review.md S14）：打磨轮第 2 波已把清单 10 处全部换成 tracing，
//! 并补换 vault.rs / notes.rs 的其余生产路径（vault.rs 基准测试 #[cfg(test)] 里的 eprintln
//! 是测试输出，保留）。登记在案但未替换：cloud_sync.rs 账本损坏 1 处、plugin.rs 官方插件 2 处
//! （不在 S14 原清单，见 02b-arch-sec-review.md S14 的补登记备注）。

use std::path::Path;
use std::sync::OnceLock;

use tracing_appender::non_blocking::WorkerGuard;

/// 非阻塞写入器的存活句柄：静态存放，让它活到进程退出（丢弃会丢日志）
static GUARD: OnceLock<WorkerGuard> = OnceLock::new();

/// 初始化（进程内只生效一次）：`base/logs/` 按天滚动。目录建不出来或订阅器已被设置时静默放弃——
/// 日志失败不影响业务。
pub fn init(base: &Path) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let logs = base.join("logs");
        if std::fs::create_dir_all(&logs).is_err() {
            return;
        }
        let appender = tracing_appender::rolling::Builder::new()
            .rotation(tracing_appender::rolling::Rotation::DAILY)
            .filename_prefix("nova")
            .filename_suffix("log")
            .max_log_files(14)
            .build(&logs);
        let Ok(appender) = appender else { return };
        let (writer, guard) = tracing_appender::non_blocking(appender);
        let _ = GUARD.set(guard);
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_file(true)
            .with_line_number(true)
            .with_writer(writer)
            .finish();
        let _ = tracing::subscriber::set_global_default(subscriber);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    /// 内存写入器：把事件收进共享缓冲，供断言
    #[derive(Clone)]
    struct Mem(Arc<Mutex<Vec<u8>>>);

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Mem {
        type Writer = MemWriter;
        fn make_writer(&'a self) -> Self::Writer {
            MemWriter(self.0.clone())
        }
    }

    struct MemWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for MemWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// 时间 / 级别 / 位置三要素随行给出（06 §12）；with_default 作用域内不影响全局订阅器
    #[test]
    fn a_log_line_carries_time_level_and_location() {
        let buf = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_file(true)
            .with_line_number(true)
            .with_writer(Mem(buf.clone()))
            .finish();
        tracing::subscriber::with_default(subscriber, || tracing::warn!("watch: 监听失败"));
        let text = String::from_utf8(buf.lock().unwrap().clone()).unwrap();
        assert!(text.contains("WARN"), "{text}");
        assert!(text.contains("watch: 监听失败"), "{text}");
        assert!(text.contains("logging.rs:"), "位置（文件:行号）：{text}");
        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        assert!(text.contains(&today), "时间戳：{text}");
    }

    /// 初始化建出 logs 目录、日志真正落盘（非阻塞写入器异步刷盘，轮询等待）
    #[test]
    fn init_writes_a_line_into_the_logs_dir() {
        let base = crate::util::test_dir("logging-init");
        init(&base);
        assert!(base.join("logs").is_dir());
        tracing::info!("logging init smoke");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let landed = std::fs::read_dir(base.join("logs"))
                .map(|rd| rd.flatten().any(|e| e.file_name().to_string_lossy().starts_with("nova")))
                .unwrap_or(false);
            if landed {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "日志文件没有落盘");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}
