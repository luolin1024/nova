#!/usr/bin/env node
/**
 * nova-core 权威构建（T-182 假绿教训）：源码比二进制新 = 重编 release 并 vendor 到 desktop/build/native/。
 * 探针（helpers.NOVA_CORE_CMD）与打包（vendor.mjs extraResources）统一吃这一份——陈旧二进制类问题就此绝根。
 * 用法：node scripts/build-core.mjs [--force]
 */
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const ROOT = path.resolve(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:'), '..')
const CORE_DIR = path.join(ROOT, 'app', 'core')
const OUT = path.join(CORE_DIR, 'target', 'release', 'nova-core.exe')
const VENDORED = path.join(ROOT, 'desktop', 'build', 'native', 'nova-core.exe')
const SRC_DIR = path.join(CORE_DIR, 'src')

const force = process.argv.includes('--force')
const newestSrcMtime = (() => {
  let newest = 0
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.rs')) newest = Math.max(newest, fs.statSync(p).mtimeMs)
    }
  }
  walk(SRC_DIR)
  // Cargo.toml/ migrations 常与行为相关，一并计入
  newest = Math.max(newest, fs.statSync(path.join(CORE_DIR, 'Cargo.toml')).mtimeMs)
  return newest
})()

const binMtime = fs.existsSync(OUT) ? fs.statSync(OUT).mtimeMs : 0
const stale = force || binMtime < newestSrcMtime || !fs.existsSync(VENDORED) || fs.statSync(VENDORED).mtimeMs < newestSrcMtime

if (!stale) {
  console.log(`nova-core 已是最新（${new Date(binMtime).toLocaleString()}），跳过构建`)
  // 仍保证 vendored 与最新二进制一致
  fs.copyFileSync(OUT, VENDORED)
  process.exit(0)
}

console.log(`nova-core 过期（源 ${new Date(newestSrcMtime).toLocaleString()} > 二进制 ${binMtime ? new Date(binMtime).toLocaleString() : '无'}）→ cargo build --release`)
const t0 = performance.now()
execSync('cargo build --release', { cwd: CORE_DIR, stdio: 'inherit' })
if (!fs.existsSync(OUT)) {
  console.error('构建完成但未找到 nova-core.exe（检查 cargo 输出）')
  process.exit(1)
}
fs.mkdirSync(path.dirname(VENDORED), { recursive: true })
fs.copyFileSync(OUT, VENDORED)
console.log(`✔ nova-core 构建并 vendor 完成 ${(Math.round(performance.now() - t0) / 1000).toFixed(1)}s → ${VENDORED}`)
