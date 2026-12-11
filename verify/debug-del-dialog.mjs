// 复现：删除弹窗按钮失灵根因——elementFromPoint 看按钮坐标上到底压着谁。
// 前置：desktop 构建。运行：node verify/debug-del-dialog.mjs
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-delrep-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-delrep-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3000)

// 配置：永久删除 + 关二次确认（弹窗路径=永久+关确认组合；为复现改为开确认弹 DeleteDialog）
await win.evaluate(() =>
  window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
    window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, delete_mode: 'permanent', delete_confirm: true } }),
  ),
)
await sleep(600)

// 右键 开始 目录 → 菜单点删除
const dirRow = win.locator('[data-row][data-path="开始"] [role="treeitem"]').first()
await dirRow.click({ button: 'right', timeout: 10_000 })
await sleep(600)
await win.getByRole('menuitem', { name: '删除' }).click({ timeout: 6000 }).catch(async (e) => {
  console.log('[rep] menuitem 删除 未命中，列出菜单项：')
  const items = await win.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((m) => m.textContent))
  console.log(JSON.stringify(items))
  throw e
})
await win.waitForSelector('[role="dialog"]', { timeout: 8000 })
console.log('[rep] 弹窗已出现')

const probe = await win.evaluate(() => {
  const dlg = document.querySelector('[role="dialog"]')
  const btns = [...dlg.querySelectorAll('button')].map((b) => ({ text: b.textContent, rect: b.getBoundingClientRect().toJSON() }))
  const hit = (x, y) => {
    const el = document.elementFromPoint(x, y)
    const chain = []
    let n = el
    while (n && chain.length < 6) {
      chain.push(`${n.tagName}.${(n.className || '').toString().slice(0, 40)}`)
      n = n.parentElement
    }
    return chain
  }
  const cancelBtn = btns.find((b) => b.text.includes('取消'))
  const dlgRect = dlg.getBoundingClientRect().toJSON()
  return {
    btns: btns.map((b) => b.text),
    dlgRect,
    overlayChainAtBlank: hit(dlgRect.x - 80, dlgRect.y + dlgRect.height / 2),
    cancelChain: hit(cancelBtn.rect.x + cancelBtn.rect.width / 2, cancelBtn.rect.y + cancelBtn.rect.height / 2),
    fixedParentChain: (() => {
      const c = []
      let n = dlg.parentElement
      while (n && c.length < 8) {
        const cs = getComputedStyle(n)
        c.push(`${n.tagName}.${(n.className || '').toString().slice(0, 30)}|tf=${cs.transform}|anim=${cs.animationName}|fl=${cs.filter}`)
        n = n.parentElement
      }
      return c
    })(),
  }
})
console.log('[rep] ' + JSON.stringify(probe, null, 1))
await app.close()
process.exit(0)
