// 探针：重启后 reveal-path 是否把行展开到 DOM（归档于 verify/archive/）
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const repo = 'D:/Projects/2070/nova'
const desktop = path.join(repo, 'desktop')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-probe-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const boot = async () => {
  const app = await _electron.launch({
    args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-probe-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
    cwd: desktop,
    env: { ...process.env, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30000 })
  return { app, win }
}
const { app, win } = await boot()
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15000 })
await win.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(3500)
const rel = '双链与图谱/反向链接.md'
console.log('A1 rows with 反向链接:', await win.evaluate(`[...document.querySelectorAll('[data-row]')].filter(r => r.textContent.includes('反向链接')).map(r => r.getAttribute('data-path'))`))
await win.evaluate(`window.dispatchEvent(new CustomEvent('nova:reveal-path', { detail: { path: ${JSON.stringify(rel)} } }))`)
await sleep(2000)
console.log('A1 after reveal:', await win.evaluate(`!!document.querySelector('[data-row][data-path="${rel}"]')`))
// 重启
const t = setTimeout(() => { try { app.process().kill() } catch {} }, 15000)
await Promise.race([app.close().catch(() => {}), sleep(18000)])
clearTimeout(t)
try { app.process().kill() } catch {}
await sleep(1500)
const B = await boot()
await B.win.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)
console.log('A2 top rows:', await B.win.evaluate(`[...document.querySelectorAll('[data-row]')].map(r => r.getAttribute('data-path')).slice(0, 12)`))
await B.win.evaluate(`window.dispatchEvent(new CustomEvent('nova:reveal-path', { detail: { path: ${JSON.stringify(rel)} } }))`)
await sleep(2000)
console.log('A2 after reveal:', await B.win.evaluate(`[...document.querySelectorAll('[data-row]')].filter(r => (r.getAttribute('data-path') || '').includes('反向链接') || (r.getAttribute('data-path') || '').includes('双链与图谱')).map(r => r.getAttribute('data-path'))`))
await B.app.close().catch(() => {})
try { B.app.process().kill() } catch {}
process.exit(0)
