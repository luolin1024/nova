// 删除交互重建·四配置组合×实测（负责人 2026-12-11）：
// A 永久+关确认 = 无弹窗直接删（系统回收站） B 永久+开确认 = 弹卡（无遮罩）→ 确认删
// C 回收站+关确认 = 无弹窗进 .trash           D 回收站+开确认 = 弹卡 → 进 .trash
// 另验：弹窗按钮 elementFromPoint 不再被 Milkdown 拦截；Del/Shift+Del 键位。
// 运行：node verify/delete-matrix-check.mjs
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-delmtx-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`)
}

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-delmtx-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1600, 1000)
  w.center()
})
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3500)

const makeFile = async (rel) => {
  const full = path.join(vault, rel)
  writeFileSync(full, `# t\n\n${rel}\n`)
  await sleep(4500) // watcher 入树
  return full
}
const setCfg = async (mode, confirm) => {
  // 走后端 set_settings 后必须 reload：store 的内存设置只在 boot/saveSettings 时刷新，
  // 直调 RPC 不更新内存（真实用户走设置界面不受影响——UI 保存同时更新内存）
  await win.evaluate(
    ([m, c]) =>
      window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
        window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, delete_mode: m, delete_confirm: c } }),
      ),
    [mode, confirm],
  )
  await win.reload()
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await win.waitForSelector('[data-row]', { timeout: 30_000 })
  await sleep(2500)
}
const inTrash = (rel) => existsSync(path.join(vault, '.trash', rel))
const clickTreeDelete = async (rel) => {
  const row = win.locator(`[data-row][data-path="${rel}"] [role="treeitem"]`).first()
  await row.click({ timeout: 10_000 })
  await sleep(400)
  await row.click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await win.getByRole('menuitem', { name: '删除' }).click({ timeout: 6000 })
  await sleep(900)
}
const dialogInfo = async () =>
  win.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]')
    if (!dlg) return { open: false, text: '', inDlg: false, overlayDimmed: false }
    const t = (dlg.textContent || '').replace(/\s+/g, ' ').slice(0, 90)
    const cancel = [...dlg.querySelectorAll('button')].find((b) => b.textContent.includes('取消'))
    const r = cancel?.getBoundingClientRect()
    const top = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null
    return {
      open: true,
      text: t,
      inDlg: !!top && dlg.contains(top),
      overlayDimmed: !!document.querySelector('.fixed.inset-0.bg-overlay'),
    }
  })

// ---- A：永久 + 关确认 → 无弹窗，文件消失（进系统回收站，不在 .trash）----
{
  const rel = 'case-a.md'
  const full = await makeFile(rel)
  await setCfg('permanent', false)
  await sleep(400)
  await clickTreeDelete(rel)
  const dlg = await dialogInfo()
  const gone = !existsSync(full)
  report('A 永久+关确认：无弹窗+文件消失', !dlg.open && gone, `text="${dlg.text}" gone=${gone} inTrash=${inTrash(rel)}`)
}

// ---- B：永久 + 开确认 → 浮卡（无遮罩、按钮可点）→ 点永久删除 → 消失 ----
{
  const rel = 'case-b.md'
  const full = await makeFile(rel)
  await setCfg('permanent', true)
  await sleep(400)
  await clickTreeDelete(rel)
  const dlg = await dialogInfo()
  let clicked = false
  if (dlg.open) {
    const btn = win.locator('[role="dialog"] button', { hasText: '永久删除' }).first()
    await btn.click({ timeout: 6000 })
    clicked = true
    await sleep(900)
  }
  const gone = !existsSync(full)
  report(
    'B 永久+开确认：弹卡(无遮罩/按钮可点)→确认删',
    dlg.open && dlg.inDlg && !dlg.overlayDimmed && clicked && gone,
    `text="${dlg.text}" btnHitInDlg=${dlg.inDlg} dim=${dlg.overlayDimmed} gone=${gone}`,
  )
}

// ---- C：回收站 + 关确认 → 无弹窗，进 .trash ----
{
  const rel = 'case-c.md'
  const full = await makeFile(rel)
  await setCfg('trash', false)
  await sleep(400)
  await clickTreeDelete(rel)
  const dlg = await dialogInfo()
  const gone = !existsSync(full)
  report('C 回收站+关确认：无弹窗+进 .trash', !dlg.open && gone && inTrash(rel), `text="${dlg.text}" gone=${gone} inTrash=${inTrash(rel)}`)
}

// ---- D：回收站 + 开确认 → 弹卡 → 移入回收站 ----
{
  const rel = 'case-d.md'
  const full = await makeFile(rel)
  await setCfg('trash', true)
  await sleep(400)
  await clickTreeDelete(rel)
  const dlg = await dialogInfo()
  let clicked = false
  if (dlg.open) {
    const btn = win.locator('[role="dialog"] button', { hasText: '移入回收站' }).first()
    await btn.click({ timeout: 6000 })
    clicked = true
    await sleep(900)
  }
  report('D 回收站+开确认：弹卡→进 .trash', dlg.open && clicked && !existsSync(full) && inTrash(rel), `text="${dlg.text}" clicked=${clicked}`)
}

// ---- E：快捷键 Del / Shift+Del ----
try {
  // Del（回收站+关确认 → 直接进 .trash）
  const relA = 'case-key-del.md'
  await makeFile(relA)
  await setCfg('trash', false)
  const row = win.locator(`[data-row][data-path="${relA}"] [role="treeitem"]`).first()
  await row.click({ timeout: 10_000 })
  await sleep(300)
  await win.keyboard.press('Delete')
  await sleep(1200)
  const delOk = !existsSync(path.join(vault, relA)) && inTrash(relA)

  // Shift+Del（回收站+开确认 → 永久卡 → 点永久删除；尊重确认开关的完整语义）
  const relB = 'case-key-shift.md'
  await makeFile(relB)
  await setCfg('trash', true)
  const row2 = win.locator(`[data-row][data-path="${relB}"] [role="treeitem"]`).first()
  await row2.click({ timeout: 10_000 })
  await sleep(300)
  await win.keyboard.press('Shift+Delete')
  await sleep(1200)
  let shiftOk = false
  const dlg = await dialogInfo()
  if (dlg.open && dlg.text.includes('系统回收站')) {
    await win.locator('[role="dialog"] button', { hasText: '永久删除' }).first().click({ timeout: 6000 })
    await sleep(1200)
    shiftOk = !existsSync(path.join(vault, relB))
  }
  report('E 键位：Del 进 .trash / Shift+Del 永久卡确认', delOk && shiftOk, `del=${delOk} shift=${shiftOk}`)
} catch (e) {
  report('E 键位', false, String(e).slice(0, 120))
}

await app.close()
const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
