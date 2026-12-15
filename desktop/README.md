# desktop/ — Nova 桌面客户端（主线，Electron 壳）

**迭代在此**。架构：Electron 壳（main=壳服务）+ React 前端（复用 [`app/src`](../app/src)，单一前端源）+ `nova-core` Rust sidecar（[逻辑与测试零重写](../REBUILD-PLAN.md)）。

## 快速开始

```bash
pnpm install
pnpm dev            # 开发双进程：app/ vite(:1420 热更新) + Electron 壳
NOVA_CORE_CMD=<nova-core.exe 路径> pnpm dev   # 显式指定 sidecar；缺省无 sidecar = 页面壳 + 显式错误面
pnpm build && pnpm start   # 稳定快照（无热更新；需先 cd ../app && pnpm build 出 app/dist）
```

## 结构

- `src/main/`：壳服务——窗口、`nova-core` sidecar 生命周期（spawn/健康检查/重启）、`__TAURI_INTERNALS__` 兼容桥路由（protocol.ts，方法名/参数名与 Tauri 命令 1:1）、事件推送（sidecar 通知行 → renderer listen）、`nova://` 资源协议、WebContentsView（阶段 1 嵌入式浏览器）、POC（`NOVA_POC=browser` 门控）
- `src/preload/`：contextIsolation 桥（nodeIntegration 关、sandbox 开）
- `sidecar` 协议：JSON-RPC over stdio，**无全量端点**（列表/树/图谱一律分页/游标/流式）——见 `app/src-tauri/src/nova-core/dispatch.rs` 头注

## 红线

- 外部站点跑独立 `persist:web` 分区，与笔记 IPC 面零交集；contextIsolation/sandbox 基线不破
- 前端单一源 = `app/src`，此处不拷贝不分支
- 安全基线与容量合同见 [`REBUILD-PLAN.md`](../REBUILD-PLAN.md)

## 打包与发布契约（阶段 3）

- `pnpm build`：app 前端构建 → electron-vite build → `scripts/vendor.mjs`——readability/turndown CJS 产物进 `out/main/vendor/`（终验 CR④：browser.ts 注入运行时读文件，仅 out/** 不够，browser.ts 需指向 `../vendor/`）；nova-core.exe + onnxruntime.dll 暂存 `build/native/`（gitignored）
- `pnpm dist`：build + electron-builder → `release/Nova_<版本>_x64-setup.exe`（NSIS zh-CN，沿旧 tauri 命名口径）+ `latest.yml`
- 更新通道：electron-updater → GitHub Releases `luolin1024/nova`（feed=latest.yml；**发布时安装包与 latest.yml 必须同版本同批上传**）。装包内自动写入 app-update.yml
- 安装布局：`<install>/resources/{app.asar, nova-core.exe, sample-library/, official-plugins/, skills/}` + `<install>/nova-ort-link/onnxruntime.dll`——nova-core `__bootstrap` 契约（dispatch.rs：resources.parent()/nova-ort-link）；sidecar 经 `NOVA_CORE_CMD` 指向 `<install>/resources/nova-core.exe`
- 图标单一源管线：改 logo 只改 `build/icon-source.png`（640×640，四边 10% 对称安全边距）后跑 `pnpm icons`（scripts/generate-icons.mjs）重生 `build/icon.ico`（16-256 七条目）+ `build/icons/` 全套，禁手改产物
- 应用随包资源 `desktop/resources/`（sample-library/official-plugins/skills，自 `app/src-tauri/resources`）
- 签名：证书后置（0r 裁定），未配置 signing；私钥/证书零入库
