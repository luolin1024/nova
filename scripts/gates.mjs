#!/usr/bin/env node
/**
 * 分层门禁（2026-12-19 测试提速批）：质量底线不变，把「每次迭代跑全量」的浪费拆掉。
 *   tier0  迭代中小改：双包 tsc 增量（~3s）
 *   tier1  批次中途：tier0 + 双端单测 + cargo 定向（--filter 传模块名，如 research）
 *   tier2  批次收官：tier1 + cargo 全量 +（可选 --probe <spec> 回归探针）
 * 用法：node scripts/gates.mjs <tier0|tier1|tier2> [--filter research] [--probe probe-switch-179]
 */
import { execSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'

const tier = process.argv[2] ?? 'tier0'
const filterIdx = process.argv.indexOf('--filter')
const filter = filterIdx > -1 ? process.argv[filterIdx + 1] : null
const probeIdx = process.argv.indexOf('--probe')
const probe = probeIdx > -1 ? process.argv[probeIdx + 1] : null

const run = (label, cmd, cwd) => {
  const t0 = performance.now()
  execSync(cmd, { cwd, stdio: 'inherit', shell: true })
  console.log(`✔ ${label} ${(Math.round(performance.now() - t0) / 1000).toFixed(1)}s`)
}

const steps = []
if (tier === 'tier0') {
  steps.push(['app tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'app'])
  steps.push(['desktop tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'desktop'])
} else if (tier === 'tier1') {
  steps.push(['app tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'app'])
  steps.push(['desktop tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'desktop'])
  steps.push(['app 单测', 'node --test "src/**/*.test.ts"', 'app'])
  steps.push(['desktop 单测', 'node --test "src/**/*.test.ts"', 'desktop'])
  if (filter) steps.push([`cargo 定向 (${filter})`, `cargo test --quiet ${filter}`, 'app/core'])
} else if (tier === 'tier2') {
  steps.push(['app tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'app'])
  steps.push(['desktop tsc (增量)', 'pnpm exec tsc --noEmit --incremental', 'desktop'])
  steps.push(['app 单测', 'node --test "src/**/*.test.ts"', 'app'])
  steps.push(['desktop 单测', 'node --test "src/**/*.test.ts"', 'desktop'])
  steps.push(['cargo 全量', 'cargo test --quiet', 'app/core'])
  if (probe) steps.push([`回归探针 (${probe} dev+打包)`, `node node_modules/@playwright/test/cli.js test ${probe} --reporter=list`, 'verify/e2e'])
} else {
  console.error('未知层级：tier0 | tier1 | tier2 [--filter <模块>] [--probe <spec>]')
  process.exit(2)
}

for (const [label, cmd, cwd] of steps) run(label, cmd, cwd)
console.log(`\n门禁 ${tier} 全绿（${steps.length} 步）`)
