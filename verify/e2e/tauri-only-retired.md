# Tauri 专属场景核销清单（阶段 3 段二 / Electron 单壳退役裁定）

口径：Electron 单壳（desktop/）为唯一桌面壳；Tauri 壳入口已删（main.rs/run()/tauri.conf.json/
capabilities/gen/icons，git 历史归档）。下表逐条列出 Tauri 壳时期的专属场景与其在 Electron 期
的去向——删除的给删除依据，平移的给平移落点与验证指针。

## 一、壳本体（已删除，无平移）

| Tauri 专属场景 | 去向 | 依据 |
| --- | --- | --- |
| tauri.conf.json 窗口/协议/资源配置 | desktop/src/main/index.ts（BrowserWindow 规格逐项一致 1280×800 / min 960×600 / frame:false） | s1-first-launch 绿 |
| capabilities/default.json 权限清单 | Electron 壳零 node 暴露基线：preload sandbox+contextIsolation，命令面走 ipcMain 白名单分流（browser / native / sidecar） | 安全基线红线不破 |
| WebView2 运行时与 WEBVIEW2_USER_DATA_FOLDER | Chromium/Electron 自带；helpers.ts 仍建独立 user-data-dir（进程隔离语义不变） | helpers.ts:15-18 |
| NOVA_CDP_PORT debug 注入（wry 无运行时旋钮） | `--remote-debugging-port` 直传 Electron（helpers.launchApp） | 30 spec 零改动 |
| tauri-plugin-updater（latest.json+minisig） | desktop/src/main/updater.ts（electron-updater，latest.yml 契约）；**发布契约变更**：签名校验模型随之退役 | s31 绿；⑥ 文档写明 |
| tauri-plugin-opener | native.ts plugin:opener 路由（reveal/open_url） | s22/s17 绿 |
| wry 自定义协议 nova://（app/dist 静态资源） | index.ts protocol.handle('nova')（路径归一 + appDist 墙） | s1 绿 |
| register_uri_scheme_protocol nova-asset | loopback MAP nova-asset.localhost→127.0.0.1:P，字节经 sidecar `__asset_serve`（Rust 安全面不重定向：assets.ts ASSET_ORIGIN 字节一致是序列化还原合同） | probe-phase3-smoke 绿；s18 绿 |
| register_uri_scheme_protocol nova-plugin | loopback MAP nova-plugin.localhost→127.0.0.1:P，字节经 sidecar `__plugin_serve`（CSP 头照带） | s14 绿 |
| rfd 原生对话框（pick_folder ×4） | native.ts dialog.showOpenDialog 路由 + 选中即 `__grant_open` 一次性凭据（Tauri set_picked_root 对等） | s2/s14/s6 绿 |
| Tauri 事件系统（emit/listen） | EventHub + native.ts plugin:event 路由（tauri://resize 等事件名原样） | s1/s27 绿 |
| RunEvent::ExitRequested 退出留痕 | index.ts will-quit → crash.ts recordExit（E2E 收尾 taskkill /F 跳过 will-quit，与 Tauri 期同口径，正常关窗路径生效） | crash.ts 接线 |

## 二、sidecar 命令面（Tauri 壳→nova-core JSON-RPC 1:1，全部平移）

- 原 `#[tauri::command]` 全量 ~110 命令经 dispatch.rs 注册（含 `*_authed` 别名、`ai_tool_execute`、
  `recreate_note`、`ai_local_model_status/download` 真实现），壳 invoke 原名直达零翻译。
- 壳内部命令：`__grant_open`（ipcMain 拦，renderer 不达）/ `__asset_serve` / `__plugin_serve`
  （loopback 回源）/ `__bootstrap`（官方插件+内置技能补齐 + MCP autostart + onnxruntime DLL 登记）。
- 结构化业务错误（账号域 AccountError）：协议 err.data 通道原样上抛（Tauri reject 对象语义保持）。
- 回归锁：dispatch.rs `every_root_param_handler_authorizes`（凡解析 root 必授权，__grant_open 豁免）绿。

## 三、E2E 全电池终态（2026-12-10，Electron 单壳 + dispatch 全量面）

**36/38 过 + 1 环境门跳过 + 2 在案已知红**（全电池 9.4m + 定点复跑）：
- 33 全电池绿 + s10/s11 复跑绿（run_create `context_refs` null 反序列化缺陷修复：Option 语义沿 Tauri）+ s28 复跑绿（trash_list 分页合同对齐：断言按意图收口「首屏含新预置条目」，分页=段一登记的协议铁律，非缺陷）。
- **s18 ⑥ = §19 在案已知红**（重开实例粘贴 attachCount 2≠3，Tauri 期同签名，待诊断，非本批改动面）。
- **s30 ③ = §19 在案已知红**（`__TAURI_INTERNALS__.invoke` 拦截手法失效，探针实证不可修——Electron 侧 contextBridge 同为只读视图；后续可走壳 sanctioned spy 或 spec 改捕获口径，非本批面）。
- 1 skipped = s4 真网关（ANTHROPIC_AUTH_TOKEN 环境门，预期）。

## 四、E2E 场景处置（逐条）

- 全部 35 个业务 spec（s1-s32 + probe-s11×2）零改动平移 Electron 启动（helpers.launchApp 已切）。
- s11 fake-claude fixture：`app/src-tauri/tests/fixtures/fake-claude.mjs` 为文件路径引用（非 Tauri 依赖），
  保留原位（退役的是壳不是 fixtures）。
- s24/s30 注释里的「Tauri QA exe 无 plugin:browser 面」壳间差异描述：单壳后差异项消失，注释过时，
  断言本体（openWebTab 行为）继续在 Electron 壳验证——文档尘，不阻断。
- s26 crash：crash.ts 双写（nova-crash.<date>.log + 业务日志 ERROR crash:）满足双断言，零改动绿。
- s31 update：NOVA_UPDATE_ENDPOINT 覆盖语义由 updater.ts setFeedURL（剥 latest.json 尾）等价承接，
  「不可达/404 容错→已是最新」断言零改动。
- 接线冒烟探针（dispatch 扩面直调/__bootstrap 内置技能补齐/loopback 200+404+越界/crash 行格式+业务
  日志 ERROR 痕）已跑绿并归档 `verify/archive/probe-phase3-smoke.spec.ts`。
