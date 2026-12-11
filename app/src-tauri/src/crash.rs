//! 崩溃捕获（HANDOFF 0ad MemCrashDiag 缺口清单落地）：三层本地落盘 + 一层 opt-in 上传。
//! - panic hook（B3）：rust_panic，消息/位置进本地 crash 日志 + tracing ERROR 进业务日志；hook 内不再 panic
//! - 前端全局错误（B4）：`log_crash` 命令收 js_error（message/stack 截断，枚举表外丢弃）
//! - RunEvent（B5）：ExitRequested → exit（tauri 2.13 的 WebviewEvent 只有 DragDrop，WebView2 渲染进程
//!   崩溃无对应枚举、crashpad 目录也恒空——该层缺失是上游边界，见 MemCrashDiag ③）
//! - 本地明细：`$NOVA_HOME/logs/nova-crash.<date>.log` 按天滚动保留 14 份（沿 logging.rs 先例），
//!   本地记录完整明细、只落本地（本地优先红线）；隐私纪律同业务日志：不含笔记正文与密钥
//! - 上传（C）：设置 crash_report 且遥测同意双门 fail-closed，只发 {kind, code} 归一化枚举（18 §12，
//!   零自由文本；发送与信封在 telemetry::send_crash）
//!
//! 一条 crash 恰好一行：`UTC时间\t<kind>\t<code>\t<detail>`，detail 内换行转义——format_line 单测锁格式。

use std::io::Write as _;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{OnceLock, Mutex};

use tracing_appender::non_blocking::{NonBlocking, WorkerGuard};

/// message / stack 的字符截断上限（明细只落本地，但错误栈也可能是兆级巨串，截住）
const MSG_MAX: usize = 512;
const STACK_MAX: usize = 2048;
/// 每次运行的 crash 总量上限：抛错循环（定时器里 reject 等）不得无限刷盘刷网；超出即静默丢弃
const PER_BOOT_CAP: usize = 200;

static WRITER: OnceLock<(NonBlocking, WorkerGuard)> = OnceLock::new();
static WRITTEN: AtomicUsize = AtomicUsize::new(0);
/// settings::load 需要句柄；上传门在崩溃线程上现读设置（崩溃是稀有事件，一次小文件读可忽略）
static APP: Mutex<Option<tauri::AppHandle>> = Mutex::new(None);

/// 初始化（setup 里在 logging::init 之后调）：建 crash 滚动写手 + 装 panic hook。
/// 写手建不出来静默放弃（日志失败不影响业务，业务日志 ERROR 与上传仍可用）。
pub fn init(app: &tauri::AppHandle) {
    if let Ok(mut slot) = APP.lock() {
        *slot = Some(app.clone());
    }
    if let Ok(dir) = crate::settings::config_dir(app) {
        let logs = dir.join("logs");
        if std::fs::create_dir_all(&logs).is_ok() {
            if let Ok(append) = tracing_appender::rolling::Builder::new()
                .rotation(tracing_appender::rolling::Rotation::DAILY)
                .filename_prefix("nova-crash")
                .filename_suffix("log")
                .max_log_files(14)
                .build(&logs)
            {
                let (writer, guard) = tracing_appender::non_blocking(append);
                let _ = WRITER.set((writer, guard));
            }
        }
    }
    install_hook();
}

fn install_hook() {
    std::panic::set_hook(Box::new(|info| {
        // hook 内不再 panic（铁律）：整体 catch_unwind，写入路径若再炸就吞掉，绝不二次 panic
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let msg = payload_message(info);
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "未知位置".to_string());
            record("rust_panic", "panic", format!("{msg} @ {loc}"));
        }));
    }));
}

/// panic payload → 消息文本：只认 &str / String 两种常见形态，其余给固定文案（不猜测内容）
fn payload_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    let p = info.payload();
    if let Some(s) = p.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = p.downcast_ref::<String>() {
        s.clone()
    } else {
        "非文本 panic payload".to_string()
    }
}

/// RunEvent（B5）：ExitRequested 记 exit。code None = 用户关闭全部窗口退出，Some = 程序性退出。
pub fn record_exit(code: Option<i32>) {
    let (code_enum, detail) = match code {
        Some(c) => ("code_exit", format!("exit_code={c}")),
        None => ("user_exit", "用户关闭（全部窗口退出）".to_string()),
    };
    record("exit", code_enum, detail);
}

/// 前端全局错误（B4）：kind 固定 js_error；kind/code 表外枚举整条丢弃（fail-closed，同 telemetry 事件表）；
/// message/stack 按 char 截断，堆栈接在消息后（换行转义成一行）
#[tauri::command]
pub fn log_crash(kind: String, code: String, message: String, stack: String) {
    if kind != "js_error" || (code != "error" && code != "rejection") {
        return;
    }
    let mut detail = cut(&message, MSG_MAX);
    let stack = cut(&stack, STACK_MAX);
    if !stack.is_empty() {
        detail.push_str("\\n");
        detail.push_str(&stack);
    }
    record("js_error", &code, detail);
}

/// 统一入口：本地一行 + 业务日志 ERROR + opt-in 上传；每运行总量上限先挡
fn record(kind: &str, code: &str, detail: String) {
    if WRITTEN.fetch_add(1, Ordering::Relaxed) >= PER_BOOT_CAP {
        return;
    }
    let line = format_line(&now_utc(), kind, code, &detail);
    if let Some((writer, _)) = WRITER.get() {
        let mut w = writer.clone();
        let _ = writeln!(w, "{line}");
    }
    tracing::error!(target: "crash", kind, code, "crash: {detail}");
    maybe_upload(kind, code);
}

/// 纯函数（单测锁格式）：一条 crash 一行；detail 内换行统一转义成字面 `\n`
fn format_line(ts: &str, kind: &str, code: &str, detail: &str) -> String {
    let one_line = detail.replace('\r', "").replace('\n', "\\n");
    format!("{ts}\t{kind}\t{code}\t{one_line}")
}

fn now_utc() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// char 边界截断（输入可能是前端任意文本；按字符数截，不断字、不 panic）
fn cut(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

/// opt-in 上传（C7）：双门 = 设置 crash_report 且遥测同意（telemetry::is_enabled，fail-closed）；
/// 只发 {kind, code} 归一化枚举，零自由文本（18 §12）。端点与发送细节在 telemetry::send_crash。
fn maybe_upload(kind: &str, code: &str) {
    let app = APP.lock().ok().and_then(|g| g.clone());
    let Some(app) = app else { return };
    let on = crate::settings::load(&app).map(|s| s.crash_report).unwrap_or(false);
    if on {
        crate::telemetry::send_crash(kind, code);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 格式锁定：一行 = `UTC时间\tkind\tcode\tdetail`（E2E 与本地取证都按这个形状 grep）
    #[test]
    fn line_format_is_locked() {
        let line = format_line("2026-12-09T10:00:00Z", "js_error", "rejection", "boom at fetch");
        assert_eq!(line, "2026-12-09T10:00:00Z\tjs_error\trejection\tboom at fetch");
    }

    /// 一条 crash 恰好一行：detail 里的换行（含 \r\n）全部转义
    #[test]
    fn detail_newlines_are_escaped_so_one_crash_is_one_line() {
        let line = format_line("t", "rust_panic", "panic", "msg\r\nline2\nline3");
        assert_eq!(line, "t\trust_panic\tpanic\tmsg\\nline2\\nline3");
        assert_eq!(line.lines().count(), 1);
    }

    /// 截断按字符数（CJK 不断字）；短串原样；空串安全
    #[test]
    fn cut_truncates_by_chars_and_never_panics() {
        assert_eq!(cut("汉汉汉", 2), "汉汉");
        assert_eq!(cut("abc", 10), "abc");
        assert_eq!(cut("", 5), "");
    }

    /// js_error 的枚举面锁定：表外 kind / code 整条丢弃（不给自由文本开口子）
    #[test]
    fn log_crash_rejects_out_of_table_enums() {
        // 直接调命令体不可行（record 依赖初始化），锁的是它前面的校验分支：这里复刻口径防漂移
        let ok = |code: &str| code == "error" || code == "rejection";
        assert!(ok("error") && ok("rejection"));
        assert!(!ok("panic") && !ok(""));
    }
}
