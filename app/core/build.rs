use std::{env, path::Path, path::PathBuf};
fn main() {
    copy_onnxruntime_dll();
}


/// 内置向量模型（ADR-048）用 ort 的 load-dynamic：链接期不碰 ONNX Runtime，
/// 运行期按 `onnxruntime.dll` 标准搜索顺序（含可执行文件目录）加载。这里把仓库内的
/// 运行时 DLL 拷到 target 的 exe / 测试 / 示例目录旁边，`cargo build`、`cargo test` 开箱即用。
/// 版本钉在 Microsoft.ML.OnnxRuntime 1.31.1 的 win-x64 CPU 构建（与 ort-sys 对齐）；
/// 换版本后必须重跑 `cargo test -- --ignored local_inference_smoke`。
fn copy_onnxruntime_dll() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let src = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap_or_default()).join("nova-ort-link/onnxruntime.dll");
    if !src.is_file() {
        return;
    }
    println!("cargo:rerun-if-changed={}", src.display());
    let target = PathBuf::from(env::var("CARGO_TARGET_DIR").unwrap_or_else(|_| "target".into()));
    let profile = env::var("PROFILE").unwrap_or_default();
    for dir in [target.join(&profile), target.join(&profile).join("deps"), target.join(&profile).join("examples")] {
        if dir.is_dir() {
            let _ = std::fs::copy(&src, dir.join("onnxruntime.dll"));
        }
    }
}
