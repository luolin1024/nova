// 探针 v2（切片 B：永久删除卡死）——贴近真库：2200 笔记在场（树/图/清单满载）+ big/ 2100 文件删除。
// 采样三相位：pre（点前基线）→ during（点确认到 fs 真删完成）→ after（fs 完成 +10s，覆盖删后同步/重渲染）。
// A) renderer 主线程往返 evaluate('1+1')  B) e2e invoke get_settings 全链延迟。>500ms 记异常。
// 用法：node verify/archive/probe-s28-freeze.mjs <nova-core.exe 路径> [标签]
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
const MODE = process.argv[4] === 'clear' ? 'clear' : 'delete'
const repo = path.resolve(here, '..', '..')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const CORE = process.argv[2] || 'D:/navo-target-qa/debug/nova-core.exe'
const LABEL = process.argv[3] || 'baseline'
const PORT = 9459
const RUN = `${repo}/verify/run-pdelete-1210`
const HOME = `${RUN}/home`
const USERDATA = `${RUN}/userdata`
const VAULT = `${RUN}/vault`
const NOTES = 2200   // 在场笔记（树/图/清单满载）
const BIG_FILES = 21000  // 21000 文件：SSD 上删除也拉长到 ~10s+，把「事件漏出→同步风暴」窗口放大到可测
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
for (const d of [HOME, USERDATA, `${VAULT}/pages`, `${VAULT}/big`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
const note = '# 笔记\n\n' + '正文段落。'.repeat(40) + ' [[g/链接目标]]\n'
for (let i = 0; i < NOTES; i++) fs.writeFileSync(`${VAULT}/pages/n${String(i).padStart(4, '0')}.md`, note)
const bigBody = '# 大目录文件\n\n' + 'x'.repeat(1200) + '\n'
for (let i = 0; i < BIG_FILES; i++) fs.writeFileSync(`${VAULT}/big/f${String(i).padStart(4, '0')}.md`, bigBody)
if (MODE === 'clear') {
  for (let i = 0; i < BIG_FILES; i++) {
    const sub = `${VAULT}/.trash/巨目录/子${i % 20}`
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(`${sub}/f${String(i).padStart(4, '0')}.md`, bigBody)
  }
}
// delete_mode=permanent（直删路径）；clear 模式走回收站清空，与 delete_mode 无关
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault', delete_mode: 'permanent', delete_confirm: true }))
await sleep(1200) // s28 同款：配置落定再拉壳

const killTree = (pid) => { try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }) } catch {} }
const electron = path.join(repo, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')

const child = spawn(electron, [
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${USERDATA}`,
  path.join(repo, 'desktop', 'out', 'main', 'index.js'),
], { cwd: path.join(repo, 'desktop'), stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: CORE } })
child.stderr?.on('data', (c) => process.stderr.write(`[electron:err] ${c}`))

let page, browser
try {
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some((t) => t.type === 'page')) {
        browser = await (requireFromApp('playwright/test').chromium).connectOverCDP(`http://127.0.0.1:${PORT}`)
        const ctx = browser.contexts()[0]
        page = ctx.pages()[0] ?? (await ctx.newPage())
        break
      }
    } catch {}
    await sleep(1000)
  }
  if (!page) throw new Error('CDP 未就绪')

  const until = async (expr, ms, step = 400) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try { if (await page.evaluate(expr)) return true } catch {}
      await sleep(step)
    }
    return false
  }
  const treeHas = (p) => `[...document.querySelectorAll('[data-row]')].some(r => r.dataset.path === ${JSON.stringify(p)})`
  // 沿 s28 序列：首启遥测同意弹窗先放行；若库未自动开（空态），直接 invoke open_vault 兜底
  await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`).catch(() => {})
  await sleep(600)
  const settings = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('get_settings', {})`).catch(e => ({ err: String(e) }))
  console.log(`[probe-diag] last_vault=${JSON.stringify(settings?.last_vault ?? settings)}`)
  if (!(await until(`!!document.querySelector('.ProseMirror')`, 8000, 400))) {
    console.log('[probe-diag] 库未自动开，invoke open_vault 兜底')
    await page.evaluate(`window.__TAURI_INTERNALS__.invoke('open_vault', { root: ${JSON.stringify(VAULT)} })`)
  }
  if (!(await until(`!!document.querySelector('.ProseMirror')`, 150000, 500))) {
    console.error('[probe-diag] body:', JSON.stringify(await page.evaluate('document.body.innerText.slice(0, 300)').catch(e => 'EVAL_FAIL ' + e.message)))
    throw new Error('编辑器未就绪')
  }
  if (MODE === 'delete') {
    if (!(await until(treeHas('big'), 150000, 500))) {
      console.error('[probe-diag] body:', JSON.stringify(await page.evaluate('document.body.innerText.slice(0, 300)').catch(e => 'EVAL_FAIL ' + e.message)))
      throw new Error('目录树未列出 big（索引未完成）')
    }
  } else {
    if (!(await until(treeHas('pages'), 150000, 500))) throw new Error('目录树未就绪（索引未完成）')
  }
  await sleep(3000) // 首索引/首渲染尘埃落定，pre 基线才干净

  // ---- 三相位采样 ----
  const samples = []
  let phase = 'pre'
  let sampling = true
  const loop = async (kind, fn, every) => {
    while (sampling) {
      const t = Date.now()
      let ok = true
      try { await fn() } catch { ok = false }
      samples.push({ kind, phase, ms: Date.now() - t, ok })
      await sleep(every)
    }
  }
  const L1 = loop('eval', () => page.evaluate('1+1'), 60)
  const L2 = loop('get_settings', () => page.evaluate(`window.__TAURI_INTERNALS__.invoke('get_settings', {})`), 150)
  const mark = (label) => samples.push({ kind: 'mark', phase, label, ms: 0, ok: true })

  // pre 基线 3s
  await sleep(3000)
  mark('click-begin')
  const t0 = Date.now()
  if (MODE === 'delete') {
    await page.evaluate(`document.querySelector('[data-row][data-path="big"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    await until(`!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 200)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除')?.click()`)
  } else {
    // 设置 → 文件与链接 → 回收站 → 清空回收站（两段式；按钮定位沿 s28 的 trashBtn IIFE 形状）
    const trashBtn = (text) => `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(text)})?.click(); return true })()`
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await sleep(600)
    await page.evaluate(`[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`)
    await until(`document.body.innerText.includes('回收站')`, 15000, 300)
    await page.evaluate(trashBtn('清空回收站'))
    await sleep(300)
    await page.evaluate(trashBtn('再点一次确认清空（不可恢复）'))
  }
  phase = 'during'
  mark('click-done')
  const delEnd = Date.now()
  let goneMs = -1
  while (Date.now() - delEnd < 180000) {
    if (MODE === 'delete' ? !fs.existsSync(`${VAULT}/big`) : !fs.existsSync(`${VAULT}/.trash/巨目录`)) { goneMs = Date.now() - t0; break }
    await sleep(150)
  }
  phase = 'after'
  mark(goneMs >= 0 ? `fs-gone(${goneMs}ms)` : 'fs-gone-TIMEOUT')
  // clear 模式不查树（设置弹窗内文案时序不稳），fs 真删为准
  if (MODE === 'delete') {
    const treeGone = await until(`!${treeHas('big')}`, 30000, 300)
    mark(treeGone ? 'tree-gone' : 'tree-gone-TIMEOUT')
  }
  await sleep(10000) // 覆盖删后 vault-fs-changed → sync → 全量重渲染窗口
  sampling = false
  await Promise.allSettled([L1, L2])

  const sum = (xs, kind) => {
    const v = xs.filter(s => s.kind === kind && s.ok).map(s => s.ms)
    return { n: v.length, max: v.length ? Math.max(...v) : 0, over500: v.filter(m => m >= 500).length }
  }
  const failN = samples.filter(s => !s.ok).length
  const byPhase = {}
  for (const p of ['pre', 'during', 'after']) {
    const xs = samples.filter(s => s.phase === p)
    byPhase[p] = { eval: sum(xs, 'eval'), get_settings: sum(xs, 'get_settings') }
  }
  console.log(`[${LABEL}] core=${CORE}  vault=${NOTES}笔记在场 + big/${BIG_FILES}文件`)
  console.log(`marks:`, samples.filter(s => s.kind === 'mark').map(s => s.label).join(' | '))
  for (const [p, v] of Object.entries(byPhase)) console.log(`${p.padEnd(7)} eval=${JSON.stringify(v.eval)}  get_settings=${JSON.stringify(v.get_settings)}`)
  console.log(`invoke 失败样本: ${failN}`)
  const bad = samples.filter(s => s.ok && s.ms >= 500 && s.kind !== 'mark')
  if (bad.length) console.log(`>500ms 样本(前20):`, JSON.stringify(bad.slice(0, 20)))
  fs.writeFileSync(`${RUN}/probe-result-${LABEL}.json`, JSON.stringify(samples))
} finally {
  try { await browser?.close() } catch {}
  killTree(child.pid)
  await sleep(3000)
}
