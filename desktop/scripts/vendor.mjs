// 打包物料装配：`pnpm build` 尾段（electron-vite build 之后、electron-builder 之前）跑一次。
// 1) readability/turndown CJS 产物 → out/main/vendor/（终验 CR④：browser.ts 注入运行时读文件，
//    仅 out/** 不够；布局保持 <vendor>/<pkg> 原样，browser.ts 改指向 vendor 即可）
// 2) nova-core.exe + onnxruntime.dll → build/native/（extraResources/extraFiles 暂存位，
//    build 产物不入库，见根 .gitignore；electron-builder yml 只引相对路径）
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repo = path.resolve(desktop, '..')

// QA 常驻缓存（CLAUDE.md 产物落位纪律：navo-target-qa 铁律保留），最新 nova-core 构建在此
const NOVA_CORE_SRC = process.env.NOVA_CORE_EXE ?? path.join(repo, 'desktop/build/native/nova-core.exe') // build-core.mjs 权威构建产物（T-182：禁再指陈旧外部副本）

const FILES = [
  // readability / turndown（pnpm symlink 布局，copyFileSync 沿链接取实体文件）
  ['node_modules/@mozilla/readability/Readability.js', 'out/main/vendor/@mozilla/readability/Readability.js'],
  ['node_modules/@mozilla/readability/LICENSE.md', 'out/main/vendor/@mozilla/readability/LICENSE.md'],
  ['node_modules/turndown/dist/turndown.js', 'out/main/vendor/turndown/dist/turndown.js'],
  ['node_modules/turndown/LICENSE', 'out/main/vendor/turndown/LICENSE'],
  // native 物料暂存（electron-builder 从 build/native 引用）
  [NOVA_CORE_SRC, 'build/native/nova-core.exe'],
  [path.join(repo, 'app/core/nova-ort-link/onnxruntime.dll'), 'build/native/onnxruntime.dll'],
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

// dev-app-update.yml：electron-updater 的 dev 态配置面（unpackaged 运行 check/download 都会读它解析
// updaterCacheDirName，缺文件 = ENOENT 噪音；QA exe / E2E 的 unpackaged 运行同坑，T-169 实证）。
// feed 实际来源 = 启动期 setFeedURL（NOVA_UPDATE_ENDPOINT 覆盖或 settings 更新源解析），此处只是占位。
mkdirSync(path.join(desktop, 'out/main'), { recursive: true })
writeFileSync(path.join(desktop, 'out/main/dev-app-update.yml'), 'provider: generic\nurl: https://github.com/luolin1024/nova/releases/latest/download/\nupdaterCacheDirName: nova-updater\n')
console.log('[vendor] out/main/dev-app-update.yml ← 占位（dev 态 updater 配置面）')
