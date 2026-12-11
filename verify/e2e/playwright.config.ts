// Playwright 全链路 E2E（负责人点名，HANDOFF §0r）：connectOverCDP 驱动真实 WebView2 QA 实例。
// 浏览器不用 playwright 下载的——沿 NOVA_CDP_PORT 通道连 D:/navo-target-qa 的隔离构建。
// 报告/工件落 verify/run-review/e2e/（.gitignore 已覆盖 verify/run-review/）。
// 前置：pnpm dev（vite 1420，debug exe 的 devUrl）；s4 需 ANTHROPIC_AUTH_TOKEN 环境变量。
import { defineConfig } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..') // 仓库根按本文件位置解析（曾硬编码 navo 路径，目录改名 nova 后失效）
const OUT = `${ROOT}/verify/run-review/e2e`

export default defineConfig({
  testDir: __dirname,
  outputDir: `${OUT}/artifacts`,
  globalTeardown: './teardown.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  globalTimeout: 60 * 60_000,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { outputFolder: `${OUT}/report`, open: 'never' }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
  },
})

// 报告目录进 gitignore 的兜底核对（verify/run-review/ 已在 .gitignore，防被移除后悄悄入库）
const gitignore = fs.readFileSync(`${ROOT}/.gitignore`, 'utf8')
if (!gitignore.includes('verify/run-review/')) {
  throw new Error('.gitignore 缺少 verify/run-review/，E2E 产物将污染仓库')
}
