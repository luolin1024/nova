import { defineConfig } from 'electron-vite'

// 只编 main + preload；renderer 复用 app/ 的 vite 工程（前端单一源，零拷贝）：
// dev：scripts/dev.mjs 起 app/ 的 vite(:1420) 并注入 ELECTRON_RENDERER_URL；
// prod：app dist 由 `pnpm build` 先行产出，main 直接 loadFile app/dist。
export default defineConfig({
  main: {},
  preload: {},
})
