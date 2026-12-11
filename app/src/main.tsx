import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
// 编辑器与 AI 消息样式全局只挂这一次，顺序即加载顺序：Crepe 主题在前，editor.css 覆盖在后
//（AI 坞先于任何编辑器打开时 .nova-md / .wiki-pill 样式也必须已就位——打磨七波 3）
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
import "./styles/editor.css";
import App from "./App";
import { invoke } from "@tauri-apps/api/core";
import { applyThemeMirror } from "./lib/store";

// 崩溃捕获 B4（MemCrashDiag 缺口清单）：前端全局错误 / 未处理拒绝 → log_crash 落本地 crash 日志。
// 只在桌面壳里挂（浏览器预览无 IPC）；是否上传由 Rust 侧 opt-in 双门决定，这里只管落盘。
if ("__TAURI_INTERNALS__" in window) {
  const report = (code: "error" | "rejection", err: unknown, fallback: string) => {
    const e = err instanceof Error ? err : null;
    void invoke("log_crash", {
      kind: "js_error",
      code,
      message: e?.message ?? fallback,
      stack: typeof e?.stack === "string" ? e.stack : "",
    }).catch(() => {});
  };
  window.addEventListener("error", (e) => report("error", e.error, e.message || "(资源加载失败)"));
  window.addEventListener("unhandledrejection", (e) => report("rejection", e.reason, String(e.reason ?? "(未处理拒绝)")));
}

// 首帧前先按上次的主题上色，避免闪一下浅色；设置读回来后以设置为准
applyThemeMirror();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
