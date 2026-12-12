import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],

  // mermaid（T-60）按需动态 import：预声明进 optimizeDeps，避免 dev 首次加载触发依赖
  // 预构建后的整页 reload 打断编辑器；产物侧不受影响（build 仍按动态 import 分包）
  optimizeDeps: {
    include: ["mermaid"],
  },
  // Tauri expects a fixed port, fail if that port is not available
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: false,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
