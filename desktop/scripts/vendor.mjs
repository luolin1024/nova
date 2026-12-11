// 打包物料装配：`pnpm build` 尾段（electron-vite build 之后、electron-builder 之前）跑一次。
// 1) readability/turndown CJS 产物 → out/main/vendor/（终验 CR④：browser.ts 注入运行时读文件，
//    仅 out/** 不够；布局保持 <vendor>/<pkg> 原样，browser.ts 改指向 vendor 即可）
// 2) nova-core.exe + onnxruntime.dll → build/native/（extraResources/extraFiles 暂存位，
//    build 产物不入库，见根 .gitignore；electron-builder yml 只引相对路径）
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repo = path.resolve(desktop, '..')

// QA 常驻缓存（CLAUDE.md 产物落位纪律：navo-target-qa 铁律保留），最新 nova-core 构建在此
const NOVA_CORE_SRC = process.env.NOVA_CORE_EXE ?? 'D:/navo-target-qa/debug/nova-core.exe'

const FILES = [
  // readability / turndown（pnpm symlink 布局，copyFileSync 沿链接取实体文件）
  ['node_modules/@mozilla/readability/Readability.js', 'out/main/vendor/@mozilla/readability/Readability.js'],
  ['node_modules/@mozilla/readability/LICENSE.md', 'out/main/vendor/@mozilla/readability/LICENSE.md'],
  ['node_modules/turndown/dist/turndown.js', 'out/main/vendor/turndown/dist/turndown.js'],
  ['node_modules/turndown/LICENSE', 'out/main/vendor/turndown/LICENSE'],
  // native 物料暂存（electron-builder 从 build/native 引用）
  [NOVA_CORE_SRC, 'build/native/nova-core.exe'],
  [path.join(repo, 'app/src-tauri/nova-ort-link/onnxruntime.dll'), 'build/native/onnxruntime.dll'],
]

for (const [src, dst] of FILES) {
  const from = path.isAbsolute(src) ? src : path.join(desktop, src)
  const to = path.join(desktop, dst)
  if (!existsSync(from)) {
    console.error(`[vendor] 缺物料：${from}（打包无法继续）`)
    process.exit(1)
  }
  mkdirSync(path.dirname(to), { recursive: true })
  copyFileSync(from, to)
  console.log(`[vendor] ${dst} ← ${path.relative(desktop, from)} (${Math.round(statSync(to).size / 1024)}KB)`)
}
