import { defineConfig } from '@playwright/test'
import path from 'node:path'

export default defineConfig({
  testDir: __dirname,
  outputDir: path.join(__dirname, 'artifacts'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 420_000,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
})
