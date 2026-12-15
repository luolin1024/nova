//! 内置向量模型（ADR-048 路线 b）：设置页一键下载 + 本地 ONNX 推理（ort + tokenizers）。
//! 模型不进安装包：首次使用从下载源拉到 `$NOVA_HOME/models/`，边下边算 SHA256，
//! 与常量对上才落盘启用。huggingface.co 直连在国内多数网络不可达，下载源用 ModelScope 镜像。
//! 选型：`bge-small-zh-v1.5` 的 INT8 动态量化导出（约 24 MB，512 维），中文优化小模型。

use std::fs;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokenizers::{PaddingParams, Tokenizer, TruncationParams};

use crate::util::Res;

/// 切片向量的存储键；换内置模型版本 = 换键 = 全部重新向量化（与远端向量模型互不混用）
pub const MODEL_ID: &str = "local/bge-small-zh-v1.5-int8";

/// 下载源与 SHA256 写为常量（ADR-048）。模型 = Xenova 导出的 `model_quantized.onnx`（INT8 量化）。
const MODEL_FILE: &str = "bge-small-zh-v1.5-int8.onnx";
const MODEL_URL: &str = "https://modelscope.cn/api/v1/models/Xenova/bge-small-zh-v1.5/repo?Revision=master&FilePath=onnx/model_quantized.onnx";
const MODEL_SHA256: &str = "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc";
const MODEL_BYTES: u64 = 24_010_842;
const TOKENIZER_FILE: &str = "bge-small-zh-v1.5-tokenizer.json";
const TOKENIZER_URL: &str = "https://modelscope.cn/api/v1/models/Xenova/bge-small-zh-v1.5/repo?Revision=master&FilePath=tokenizer.json";
const TOKENIZER_SHA256: &str = "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26";
const TOKENIZER_BYTES: u64 = 439_125;

/// 随仓库分发的推理运行时 `nova-ort-link/onnxruntime.dll`（Microsoft.ML.OnnxRuntime 1.31.1，
/// win-x64 CPU；load-dynamic 运行期加载）。换版本：换文件 + 改这里的哈希 + 跑推理冒烟
/// 仓库内 onnxruntime.dll 的钉死哈希，仅测试校验用（随应用分发，换包必须同步）
#[cfg(test)]
pub const RUNTIME_DLL_SHA256: &str = "cb2fa518b18356617f6f9f460c012501da2819ec7e5c1d80bd8f5de20492db0c";

/// 一次推理一批多少段文本（限内存；推理全程持锁，天然串行）
const BATCH: usize = 8;
/// bge-small-zh-v1.5 的最大输入长度（token；`tokenizers::TruncationParams::default()` 同值）
const MAX_TOKENS: usize = 512;

pub fn model_path(models: &Path) -> PathBuf {
    models.join(MODEL_FILE)
}

pub fn tokenizer_path(models: &Path) -> PathBuf {
    models.join(TOKENIZER_FILE)
}

/// 下载的整体体量（设置页展示「约 24 MB」用）
pub fn total_bytes() -> u64 {
    MODEL_BYTES + TOKENIZER_BYTES
}

/// 两个文件都在 = 视为就绪。完整性由下载落盘前的 SHA256 校验保证，这里不再每次全量哈希
pub fn downloaded(models: &Path) -> bool {
    model_path(models).is_file() && tokenizer_path(models).is_file()
}

/// 删除已下载的两文件（设置页 ⋯ 菜单两步确认后调用，T-129②）。任一不存在按已删处理（幂等）；
/// 状态判定 = 文件存在性（`downloaded`），删完自然复位、下载入口恢复
pub fn delete(models: &Path) -> Res<()> {
    for path in [model_path(models), tokenizer_path(models)] {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("删除内置模型文件失败（{}）：{e}", path.display())),
        }
    }
    Ok(())
}

fn sha256_of(path: &Path) -> Res<String> {
    let mut hasher = Sha256::new();
    let mut file = fs::File::open(path).map_err(|e| format!("无法读取 {path:?}：{e}"))?;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取 {path:?} 失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 逐一核对文件哈希（下载后或排查损坏时用）
pub fn verify(models: &Path) -> Res<()> {
    for (path, want) in [(model_path(models), MODEL_SHA256), (tokenizer_path(models), TOKENIZER_SHA256)] {
        let got = sha256_of(&path)?;
        if got != want {
            return Err(format!(
                "内置向量模型文件校验失败（{}）：请在设置里重新下载",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
    }
    Ok(())
}

fn bad_download(detail: String) -> String {
    format!("内置向量模型下载失败：{detail}")
}

/// 同一时刻只允许一个下载（设置页与确认框并发点击时后来者直接报错，避免写坏同一个 .part）
static DOWNLOADING: AtomicBool = AtomicBool::new(false);

struct DownloadGuard;

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        DOWNLOADING.store(false, Ordering::SeqCst);
    }
}

/// 下载并校验，全部成功才返回。`on_progress(received, total)` 按流式读取节奏回调（总体进度跨文件累计）。
/// 已存在且哈希一致的文件跳过，不重复下载。中途失败删除半截文件（`.part`）。
pub fn download(models: &Path, on_progress: &dyn Fn(u64, u64)) -> Res<()> {
    if DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Err(bad_download("已有一个下载在进行中，请等它结束".into()));
    }
    let _guard = DownloadGuard;
    download_inner(models, on_progress)
}

fn download_inner(models: &Path, on_progress: &dyn Fn(u64, u64)) -> Res<()> {
    fs::create_dir_all(models).map_err(|e| bad_download(format!("无法创建目录 {models:?}：{e}")))?;
    let grand_total = total_bytes();
    let mut done_before = 0u64;
    let items = [
        (MODEL_URL, MODEL_SHA256, MODEL_BYTES, model_path(models)),
        (TOKENIZER_URL, TOKENIZER_SHA256, TOKENIZER_BYTES, tokenizer_path(models)),
    ];
    for (url, sha, size, path) in items {
        // 已就位的文件（哈希一致）跳过：断点续传语义
        if path.is_file() {
            let got = sha256_of(&path)?;
            if got == sha {
                done_before += size;
                on_progress(done_before, grand_total);
                continue;
            }
            let _ = fs::remove_file(&path);
        }
        let resp = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(20))
            .timeout_read(Duration::from_secs(120))
            .build()
            .get(url)
            .call()
            .map_err(|e| bad_download(e.to_string()))?;
        let part = path.with_extension("part");
        let write = || -> Res<()> {
            let mut reader = resp.into_reader();
            let mut file = BufWriter::new(fs::File::create(&part).map_err(|e| format!("无法写入 {part:?}：{e}"))?);
            let mut hasher = Sha256::new();
            let mut received = 0u64;
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = reader.read(&mut buf).map_err(|e| format!("下载中断：{e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                file.write_all(&buf[..n]).map_err(|e| format!("写入失败：{e}"))?;
                received += n as u64;
                on_progress(done_before + received, grand_total.max(done_before + received));
            }
            file.flush().map_err(|e| format!("写入失败：{e}"))?;
            let got = format!("{:x}", hasher.finalize());
            if got != sha {
                return Err("内容校验失败（SHA256 不符），请重试；若反复失败，请检查网络或稍后再试".into());
            }
            Ok(())
        };
        match write() {
            Ok(()) => {
                fs::rename(&part, &path).map_err(|e| bad_download(format!("无法落盘：{e}")))?;
            }
            Err(e) => {
                let _ = fs::remove_file(&part);
                return Err(bad_download(e));
            }
        }
        done_before += size;
    }
    // 收尾整体复核一遍（下载时已逐块哈希，这里是最终口径）：文件已落盘、哈希与常量一致
    verify(models)?;
    Ok(())
}

// ---------- 本地推理 ----------

/// 打包场景的运行时 DLL 路径：命令层按 Tauri 资源目录（bundle.resources 把 DLL 装到安装根）
/// 解析后在这里登记；未登记（单元测试 / dev）回落「可执行文件同目录」。
/// 进程内只取第一次登记——环境本身也只初始化一次，两者口径必须一致。
static DLL_PATH: OnceLock<PathBuf> = OnceLock::new();

/// 登记运行时 DLL 的绝对路径（已验证存在）；重复登记以第一次为准
pub fn set_dll_path(path: PathBuf) {
    let _ = DLL_PATH.set(path);
}

/// 运行时 DLL 探测（纯函数，单测直测）：显式登记优先，否则沿 exe 位置候选序——
/// dev/QA 由 build.rs 把 DLL 拷在 exe 同目录；打包布局 exe 在 resources/、DLL 在
/// 安装根 nova-ort-link/（= exe 目录的父级）。不再依赖 `__bootstrap` 先登记：
/// 装配时序/装配失败不再影响向量可用性（1214 修复 #6）。
fn find_runtime_dll(registered: Option<PathBuf>, exe: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(p) = registered.filter(|p| p.is_file()) {
        return Some(p);
    }
    let dir = exe?.parent()?.to_path_buf();
    let mut candidates = vec![dir.join("onnxruntime.dll"), dir.join("nova-ort-link").join("onnxruntime.dll")];
    if let Some(parent) = dir.parent() {
        candidates.push(parent.join("nova-ort-link").join("onnxruntime.dll"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 进程内唯一的推理环境（ort 限制一个进程一个 Environment）。
/// ort 以 load-dynamic 链接。必须用 `init_from` 给出完整路径：按名字 `LoadLibrary("onnxruntime.dll")`
/// 会命中 `C:\Windows\System32` 里 Windows 自带的同名 DLL（无 C API 导出），直接把进程带崩
fn env() -> Res<&'static ort::environment::Environment> {
    static ENV: OnceLock<ort::environment::Environment> = OnceLock::new();
    if let Some(e) = ENV.get() {
        return Ok(e);
    }
    let dll = find_runtime_dll(DLL_PATH.get().cloned(), std::env::current_exe().ok())
        .ok_or("找不到 onnxruntime.dll：安装根 nova-ort-link/ 与 exe 同目录均未命中（请重装或补齐运行时文件）")?;
    let e = ort::environment::init_from(&dll)
        .map_err(|e| format!("加载 onnxruntime.dll 失败（{dll:?}）：{e}"))?
        .with_name("nova-embed")
        .with_telemetry(false)
        .build()
        .map_err(|e| format!("本地推理环境初始化失败：{e}"))?;
    // 并发下只有一个能 set 成功；输的线程直接用赢家的
    let _ = ENV.set(e);
    ENV.get().ok_or_else(|| "本地推理环境初始化失败".to_string())
}

struct Engine {
    dir: PathBuf,
    tokenizer: Tokenizer,
    session: ort::session::Session,
}

fn runtime_err(context: &str) -> impl Fn(ort::Error) -> String + '_ {
    move |e| format!("{context}：{e}")
}

impl Engine {
    fn load(dir: &Path) -> Res<Engine> {
        let mut tokenizer = Tokenizer::from_file(tokenizer_path(dir)).map_err(|e| format!("内置分词器加载失败：{e}"))?;
        tokenizer
            .with_truncation(Some(TruncationParams { max_length: MAX_TOKENS, ..TruncationParams::default() }))
            .map_err(|e| format!("内置分词器配置失败：{e}"))?;
        tokenizer.with_padding(Some(PaddingParams::default()));
        let session = ort::session::Session::builder(env()?)
            .map_err(runtime_err("本地推理会话创建失败"))?
            .commit_from_file(model_path(dir))
            .map_err(|e| format!("内置向量模型加载失败：{e}"))?;
        Ok(Engine { dir: dir.to_path_buf(), tokenizer, session })
    }

    /// 一批文本的向量（BGE 官方用法：取 [CLS] 向量做 L2 归一化）
    fn embed(&mut self, texts: &[String]) -> Res<Vec<Vec<f32>>> {
        let mut out = Vec::with_capacity(texts.len());
        for batch in texts.chunks(BATCH) {
            let encodings = self
                .tokenizer
                .encode_batch(batch.to_vec(), true)
                .map_err(|e| format!("内置分词器编码失败：{e}"))?;
            let seq = encodings.first().map(|e| e.len()).unwrap_or(0);
            if seq == 0 {
                return Err("内置分词器没有产出任何 token".into());
            }
            let rows = encodings.len();
            let mut ids = Vec::with_capacity(rows * seq);
            let mut mask = Vec::with_capacity(rows * seq);
            for e in &encodings {
                ids.extend(e.get_ids().iter().map(|&t| i64::from(t)));
                mask.extend(e.get_attention_mask().iter().map(|&m| i64::from(m)));
            }
            let shape = [rows as i64, seq as i64];
            let ids = ort::value::Tensor::from_array((shape, ids)).map_err(runtime_err("本地推理输入构建失败"))?;
            let mask = ort::value::Tensor::from_array((shape, mask)).map_err(runtime_err("本地推理输入构建失败"))?;
            let needs_types = self.session.inputs().iter().any(|i| i.name() == "token_type_ids");
            let outputs = if needs_types {
                let types = ort::value::Tensor::from_array((shape, vec![0i64; rows * seq])).map_err(runtime_err("本地推理输入构建失败"))?;
                self.session
                    .run(ort::inputs!["input_ids" => ids, "attention_mask" => mask, "token_type_ids" => types])
                    .map_err(runtime_err("本地推理失败"))?
            } else {
                self.session
                    .run(ort::inputs!["input_ids" => ids, "attention_mask" => mask])
                    .map_err(runtime_err("本地推理失败"))?
            };
            let (out_shape, data) = outputs["last_hidden_state"].try_extract_tensor::<f32>().map_err(runtime_err("本地推理输出读取失败"))?;
            let shape: Vec<_> = out_shape.as_ref().to_vec();
            let (batch, seq, dim) = match shape[..] {
                [b, s, d] if b > 0 && s > 0 && d > 0 => (b as usize, s as usize, d as usize),
                _ => return Err(format!("内置向量模型输出形状不对：{shape:?}")),
            };
            if data.len() < batch * seq * dim {
                return Err(format!("内置向量模型输出数据不足：{} < {batch}×{seq}×{dim}", data.len()));
            }
            for row in 0..batch {
                // [CLS] 在每行的位置 0（padding 在后面，不影响它）
                out.push(cls_normalize(&data[row * seq * dim..row * seq * dim + dim]));
            }
        }
        Ok(out)
    }
}

/// [CLS] 向量的 L2 归一化；零向量原样返回
fn cls_normalize(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm == 0.0 {
        v.to_vec()
    } else {
        v.iter().map(|x| x / norm).collect()
    }
}

/// 全局引擎：按目录懒加载；目录变化（测试或换盘）时重建。互斥锁同时限并发（推理串行）。
static ENGINE: OnceLock<Mutex<Option<Engine>>> = OnceLock::new();

/// 本地推理：一段或多段文本的向量，顺序与输入一致。模型未下载时报错（调用方据此降级）
pub fn embed(models: &Path, texts: &[String]) -> Res<Vec<Vec<f32>>> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    if !downloaded(models) {
        return Err("内置向量模型还没有下载：请在设置里下载".into());
    }
    let lock = ENGINE.get_or_init(|| Mutex::new(None));
    let mut guard = crate::util::lock(lock);
    let reload = match guard.as_ref() {
        Some(e) => e.dir != models,
        None => true,
    };
    if reload {
        *guard = Some(Engine::load(models)?);
    }
    guard.as_mut().expect("engine loaded above").embed(texts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    #[test]
    fn download_sources_and_hashes_are_pinned() {
        assert!(MODEL_URL.starts_with("https://modelscope.cn/"), "下载源必须是镜像站（直连 HF 不可达）");
        assert!(TOKENIZER_URL.starts_with("https://modelscope.cn/"));
        for sha in [MODEL_SHA256, TOKENIZER_SHA256] {
            assert_eq!(sha.len(), 64, "SHA256 是 64 位十六进制");
            assert!(sha.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert_eq!(total_bytes(), MODEL_BYTES + TOKENIZER_BYTES);
        assert!(MODEL_BYTES < 30_000_000, "内置模型走小体积量化档");
    }

    /// 仓库内的 ONNX Runtime DLL 哈希必须与常量一致：它随应用分发，换包必须同步改这里
    #[test]
    fn vendored_onnxruntime_dll_matches_the_pinned_hash() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("nova-ort-link/onnxruntime.dll");
        let data = fs::read(&src).expect("nova-ort-link/onnxruntime.dll 应随仓库存在（build.rs 会拷进 target）");
        let got = format!("{:x}", Sha256::digest(&data));
        assert_eq!(got, RUNTIME_DLL_SHA256, "onnxruntime.dll 与钉死的哈希不符：被改动或换版本未同步");
    }
    /// DLL 探测覆盖两套装机布局（1214 修复 #6）：打包 exe 在 resources/、DLL 在安装根
    /// nova-ort-link/；dev/QA 由 build.rs 拷在 exe 同目录。登记路径存在时优先
    #[test]
    fn runtime_dll_candidates_cover_dev_and_packaged_layouts() {
        let dir = test_dir("ai-local-dll");
        let pkg = dir.join("install/resources");
        let link = dir.join("install/nova-ort-link");
        fs::create_dir_all(&pkg).unwrap();
        fs::create_dir_all(&link).unwrap();
        let dll = link.join("onnxruntime.dll");
        fs::write(&dll, b"rt").unwrap();
        // 打包布局：exe = <install>/resources/nova-core.exe → 父级 nova-ort-link 命中
        assert_eq!(find_runtime_dll(None, Some(pkg.join("nova-core.exe"))), Some(dll.clone()));
        // dev 布局：DLL 与 exe 同目录（build.rs 拷贝）优先命中
        let dev = dir.join("target/debug");
        fs::create_dir_all(&dev).unwrap();
        let dev_dll = dev.join("onnxruntime.dll");
        fs::write(&dev_dll, b"rt").unwrap();
        assert_eq!(find_runtime_dll(None, Some(dev.join("nova-core.exe"))), Some(dev_dll));
        // 登记路径优先，但登记的文件不存在时回落候选序
        assert_eq!(find_runtime_dll(Some(dir.join("missing.dll")), Some(pkg.join("nova-core.exe"))), Some(dll));
        // 全部落空 → None（env() 把它转成带指引的报错）
        assert_eq!(find_runtime_dll(None, Some(dir.join("nowhere/nova-core.exe"))), None);
        assert_eq!(find_runtime_dll(None, None), None);
    }

    #[test]
    fn downloaded_and_verify_reject_missing_or_corrupt_files() {
        let dir = test_dir("ai-local-missing");
        assert!(!downloaded(&dir));
        assert!(verify(&dir).is_err(), "缺文件时校验必须失败");

        fs::write(model_path(&dir), b"model").unwrap();
        fs::write(tokenizer_path(&dir), b"tokenizer").unwrap();
        assert!(downloaded(&dir), "两个文件都在即视为就绪");
        assert!(verify(&dir).is_err(), "内容不对时校验必须失败");
    }

    #[test]
    fn delete_removes_both_files_and_is_idempotent() {
        let dir = test_dir("ai-local-delete");
        fs::write(model_path(&dir), b"model").unwrap();
        fs::write(tokenizer_path(&dir), b"tokenizer").unwrap();
        assert!(downloaded(&dir));
        delete(&dir).unwrap();
        assert!(!downloaded(&dir), "删完两文件即回到未下载态");
        assert!(!model_path(&dir).exists() && !tokenizer_path(&dir).exists());
        delete(&dir).unwrap(); // 幂等：文件已不在，再删不报错
    }

    #[test]
    fn cls_vector_is_normalized_and_zero_is_safe() {
        let v = cls_normalize(&[3.0, 4.0]);
        assert!((v[0] - 0.6).abs() < 1e-6 && (v[1] - 0.8).abs() < 1e-6, "3-4-5 三角：归一化到单位长度");
        assert_eq!(cls_normalize(&[0.0, 0.0]), [0.0, 0.0], "零向量原样返回");
    }

    /// 真实推理冒烟（需先有已下载并校验的模型）：`cargo test -- --ignored local_inference`
    #[test]
    #[ignore]
    fn local_inference_smoke() {
        let dir = std::env::temp_dir().join("nova-model-smoke");
        download(&dir, &|_, _| {}).unwrap();
        verify(&dir).unwrap();
        let vecs = embed(&dir, &["知识库检索".to_string(), "今天天气不错".to_string()]).unwrap();
        assert_eq!(vecs.len(), 2);
        assert!(vecs.iter().all(|v| v.len() == 512), "bge-small-zh-v1.5 输出 512 维：{}", vecs[0].len());
        let norm = |v: &[f32]| v.iter().map(|x| x * x).sum::<f32>().sqrt();
        assert!((norm(&vecs[0]) - 1.0).abs() < 1e-4, "向量已归一化");
        let dot: f32 = vecs[0].iter().zip(&vecs[1]).map(|(a, b)| a * b).sum();
        assert!(dot < 0.9, "语义不同的两段相似度不应过高：{dot}");
        assert!((dot * norm(&vecs[0]) * norm(&vecs[1])).abs() <= 1.0);
    }
}
