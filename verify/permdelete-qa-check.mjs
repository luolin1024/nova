// 交付取证：QA nova-core.exe 永久删除直连探针——delete_permanent 真删、真快、error 面可见。
// 运行：node verify/permdelete-qa-check.mjs
import { startCore } from './bench/rpc.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const exe = 'D:/navo-target-qa/debug/nova-core.exe'
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-pd-home-'))
const vault = mkdtempSync(path.join(os.tmpdir(), 'nova-pd-vault-'))
const vaultRoot = path.join(vault, 'lib')
mkdirSync(vaultRoot, { recursive: true })
for (let d = 0; d < 20; d++) {
  const dir = path.join(vaultRoot, `d${String(d).padStart(2, '0')}`)
  mkdirSync(dir)
  for (let f = 0; f < 100; f++) writeFileSync(path.join(dir, `n${f}.md`), `# n${f}\n\n内容 ${d}-${f}\n`)
}

const core = startCore(exe, { home, allowRoot: vaultRoot })
const mkTree = (base, dirs, files) => {
  mkdirSync(base, { recursive: true })
  for (let d = 0; d < dirs; d++) {
    mkdirSync(path.join(base, `s${d}`))
    for (let f = 0; f < files; f++) writeFileSync(path.join(base, `s${d}`, `m${f}.md`), `x\n`)
  }
}
try {
  const open = await core.timed('open_vault', { root: vaultRoot }, 60_000)
  console.log(`open_vault ${Math.round(open.ms)}ms resp=${JSON.stringify(open.v).slice(0, 100)}`)
  await core.waitEvent('vault-index-done', 60_000).catch(() => {})

  const t0 = Date.now()
  const r1 = await core.request('delete_permanent_path', { root: vaultRoot, path: 'd00' }, 30_000)
  const ms = Date.now() - t0
  const gone1 = !existsSync(path.join(vaultRoot, 'd00'))
  console.log(`d00(100 文件) ${ms}ms 已消失:${gone1} resp=${JSON.stringify(r1).slice(0, 120)}`)

  const big = path.join(vaultRoot, 'big')
  mkTree(big, 20, 100)
  const t1 = Date.now()
  const r2 = await core.request('delete_permanent_path', { root: vaultRoot, path: 'big' }, 60_000)
  const ms1 = Date.now() - t1
  const gone2 = !existsSync(big)
  // 单文件删除（用户问的口径）
  const solo = path.join(vaultRoot, 'solo.md')
  writeFileSync(solo, '# solo\n\n单文件\n')
  const t2 = Date.now()
  const r3 = await core.request('delete_permanent_path', { root: vaultRoot, path: 'solo.md' }, 30_000)
  const ms2 = Date.now() - t2
  const gone3 = !existsSync(solo)
  console.log(`solo.md(单文件) ${ms2}ms 已消失:${gone3} resp=${JSON.stringify(r3).slice(0, 120)}`)

  console.log(gone1 && gone2 && gone3 && ms < 15_000 && ms1 < 15_000 && ms2 < 15_000 ? 'QA-CHECK-PASS' : 'QA-CHECK-FAIL')
} finally {
  core.child.kill()
  await new Promise((r) => setTimeout(r, 500))
  try { rmSync(vault, { recursive: true, force: true }) } catch {}
}
