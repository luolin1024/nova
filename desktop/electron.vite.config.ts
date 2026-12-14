import { defineConfig } from 'electron-vite'
import { resolve } from 'node:path'

// 只编 main + preload；renderer 复用 app/ 的 vite 工程（前端单一源，零拷贝）：
// dev：scripts/dev.mjs 起 app/ 的 vite(:1420) 并注入 ELECTRON_RENDERER_URL；
// prod：app dist 由 `pnpm build` 先行产出，main 直接 loadFile app/dist。
// 第二入口 = T-111 脚本沙箱 worker（utilityProcess fork 目标，out/main/workflow-sandbox-worker.js）
export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'workflow-sandbox-worker': resolve('src/main/workflow-sandbox-worker.ts'),
        },
      },
    },
  },
  preload: {},
})
