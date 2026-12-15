// 一次性探针：G 步双链胶囊为什么找不到（归档前调试用）
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const core = path.join(repo, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-probe-home-'))
const ud = mkdtempSync(path.join(os.tmpdir(), 'nova-probe-ud-'))
const vault = path.join(home, 'mylib')
const jp = (...s) => path.join(vault, ...s)
mkdirSync(jp('pages'), { recursive: true })
mkdirSync(jp('journal'), { recursive: true })
mkdirSync(jp('templates'), { recursive: true })
writeFileSync(jp('pages', '已有笔记.md'), '# 已有笔记\n\n正文。\n')
writeFileSync(jp('templates', '日志模板.md'), '# {{title}}\n')
writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ recent_vaults: [vault], last_vault: vault, mode: 'vault', journal_folder: 'journal', pages_folder: 'pages', templates_folder: 'templates', delete_confirm: false }))

const app = await _electron.launch({
  args: ['--user-data-dir=' + ud, path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: core, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30000 })
await win.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)
await win.evaluate(`window.dispatchEvent(new CustomEvent('nova:reveal-path', { detail: { path: 'pages/已有笔记.md' } }))`)
await sleep(1500)
const domClick = `(() => {
  const el = document.querySelector('[data-row][data-path="pages/已有笔记.md"]')
  const r = el.getBoundingClientRect()
  for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: r.left + 20, clientY: r.top + 8 }))
  return 'ok'
})()`
console.error('open row:', await win.evaluate(domClick))
await win.waitForSelector('.ProseMirror', { timeout: 15000 })
await sleep(600)
console.error('pm click:', await win.evaluate(`(() => {
  const el = document.querySelector('.ProseMirror')
  const r = el.getBoundingClientRect()
  for (const type of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: r.left + 30, clientY: r.top + 20 }))
  return document.activeElement?.className?.slice(0, 60) ?? 'none'
})()`))
await win.keyboard.press('Control+End')
await win.keyboard.insertText('\n见 [[纯名目标]] 。')
await sleep(1000)
const dump = await win.evaluate(`(() => {
  const pm = document.querySelector('.ProseMirror')
  return {
    text: pm?.textContent?.slice(-120) ?? 'no-pm',
    pills: [...document.querySelectorAll('.wiki-pill')].map((e) => e.dataset.target),
    active: document.activeElement?.className?.slice(0, 60) ?? 'none',
    html: pm?.innerHTML?.slice(-300) ?? 'no-pm',
  }
})()`)
console.error(JSON.stringify(dump, null, 2))
const clickRes = await win.evaluate(`(() => {
  const el = document.querySelector('.wiki-pill[data-target="纯名目标"]')
  if (!el) return 'no-el'
  const r = el.getBoundingClientRect()
  const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + 4, clientY: r.top + r.height / 2 }
  const parent = el.parentElement
  el.dispatchEvent(new MouseEvent('mousedown', o))
  parent.dispatchEvent(new MouseEvent('mouseup', o))
  parent.dispatchEvent(new MouseEvent('click', o))
  return 'ok:parent'
})()`)
await sleep(2000)
const after = await win.evaluate(`(() => ({
  toast: [...document.querySelectorAll('div[role="status"]')].map((e) => e.textContent),
  h1: document.querySelector('.ProseMirror h1')?.textContent ?? 'none',
  pm: !!document.querySelector('.ProseMirror'),
}))()`)
console.error('click:', clickRes, 'after:', JSON.stringify(after))

try { console.error('files:', await import('node:fs').then(m => m).readdirSync(path.join(vault, 'pages'))) } catch (e) { console.error('rderr', String(e)) }
await app.process().kill()
process.exit(0)
