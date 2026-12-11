// 诊断：点「派活给 Agent」后 FloatCard 为何自关——全文档 mousedown 留痕 + 卡片存活性采样
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-fvdiag-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-fvdiag-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.setSize(1600, 1000); w.center() })
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3000)

// 配 QA 档案（同主脚本）+ reload
await win.evaluate(async () => {
  const I = window.__TAURI_INTERNALS__
  const s = await I.invoke('get_settings')
  await I.invoke('set_settings', {
    settings: {
      ...s,
      ai_profiles: [{ id: 'qa', name: 'QA 档案', base_url: 'http://127.0.0.1:11434/v1', chat_model: 'qa-model', embed_model: '', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 }],
      active_profile_id: 'qa',
    },
  })
})
await sleep(600)
// —— 复刻 run2 前置：反馈卡 → GitHub（应用内标签）→ 切回知识库 → 设置开关 ——
await win.getByRole('button', { name: '反馈', exact: true }).click()
await win.waitForSelector('[aria-labelledby="nova-feedback-title"]', { timeout: 6000 })
const card = win.locator('[aria-labelledby="nova-feedback-title"]')
await card.getByRole('radio', { name: '建议' }).click()
await card.locator('textarea').fill('diag')
await card.getByRole('button', { name: '提交 GitHub Issue' }).click()
await sleep(2500)
console.log('web tab url:', await win.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value).filter((v) => v.startsWith('http')).join(' | ') || '(none)'))
await win.getByRole('button', { name: '知识库' }).click({ timeout: 10_000 }).catch(() => {})
await sleep(600)
await win.getByRole('button', { name: '设置（Ctrl+,）' }).click({ timeout: 10_000 })
await sleep(800)
await win.locator('[role="dialog"][aria-modal="true"] [aria-label="关闭"]').first().click()
await sleep(600)
await win.reload()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(2000)

await win.getByRole('button', { name: 'AI助手' }).click({ timeout: 10_000 })
await sleep(900)

// mousedown 留痕
await win.evaluate(() => {
  window.__md = []
  document.addEventListener('mousedown', (e) => {
    const t = e.target
    window.__md.push({
      tag: t.tagName, id: t.id, cls: String(t.className?.baseVal ?? t.className).slice(0, 60),
      label: t.closest('button')?.getAttribute('aria-label') ?? t.closest('button')?.textContent?.slice(0, 20) ?? '',
      t: Date.now(),
    })
  }, true)
})

try {
  await win.locator('button[title^="派活给 Agent"]').click({ timeout: 8000 })
} catch {
  const st = await win.evaluate(() => ({
    body: document.body.textContent.replace(/\s+/g, ' ').slice(0, 200),
    dialogs: document.querySelectorAll('[role="dialog"]').length,
    aiEmpty: document.body.textContent.includes('还没连接模型服务'),
  }))
  console.log('ENTRY-MISSING:', JSON.stringify(st))
  await win.screenshot({ path: path.join(repo, '.screenshots', 'fv-diag-entry-missing.png') })
  await Promise.race([app.close().catch(() => {}), sleep(6000)])
  try { app.process().kill() } catch {}
  process.exit(2)
}
for (let i = 0; i < 20; i++) {
  const st = await win.evaluate(() => ({
    card: !!document.querySelector('[aria-labelledby="agent-spawn-title"]'),
    ta: !!document.querySelector('textarea[aria-label="任务描述"]'),
    md: (window.__md ?? []).length,
  }))
  console.log(`t+${i * 300}ms card=${st.card} textarea=${st.ta} mousedowns=${st.md}`)
  if (!st.card && i > 0) break
  await sleep(300)
}
console.log('mousedown log:', JSON.stringify(await win.evaluate(() => window.__md)))
await win.screenshot({ path: path.join(repo, '.screenshots', 'fv-diag-spawn.png') })
await Promise.race([app.close().catch(() => {}), sleep(6000)])
try { app.process().kill() } catch {}
process.exit(0)
