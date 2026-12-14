// 探针：点「编辑」后轮询文件系统，找出副本真实落点
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import { execSync } from 'node:child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const requireFromApp = createRequire(path.join(here, '..', '..', 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const HOME = path.join(here, 'uiux-home')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const browser = await chromium.connectOverCDP('http://127.0.0.1:9223')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p => p.url().includes(':1420'))

const snap = () => {
  try {
    return execSync(`dir /s /b "${HOME}\\SKILL.md" 2>nul`, { shell: 'cmd.exe' }).toString().split('\n').map(s => s.trim()).filter(Boolean).sort()
  } catch { return [] }
}
const before = snap()
console.log('before:', JSON.stringify(before, null, 1))

await page.keyboard.press('Control+,')
await sleep(800)
await page.getByRole('button', { name: 'AI', exact: true }).click()
await sleep(300)
await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name: '技能' }).click()
await sleep(800)
const rows = await page.locator('span.text-body-lg').allTextContents()
console.log('rows:', rows)
await page.getByText('摘要提炼', { exact: true }).first().click()
await sleep(200)
await page.getByRole('button', { name: '编辑', exact: true }).first().click()
await sleep(600)
for (let i = 0; i < 10; i++) {
  const now = snap()
  const diff = now.filter(f => !before.includes(f))
  if (diff.length) { console.log(`t+${i * 300}ms NEW FILES:`, diff); break }
  await sleep(300)
}
const editor = page.locator('[aria-label^="编辑技能"]')
console.log('editor open:', await editor.count())
console.log('files tabs:', await editor.getByRole('tab').allTextContents())
// 直接在页面里查 backend 的 root 值（App state 不导出，改从 SettingsDialog props 难取——用 skillsNewerVersion 的入参探测不可行）
// 退而求其次：看副本行是否 vault_nova（有新版查询只对 vault_nova 行发起）——这里只打印 UI 态
await sleep(500)
const after = snap()
console.log('after:', JSON.stringify(after, null, 1))
console.log('vault .nova listing:')
try { console.log(execSync(`cmd /c dir /s /b "${HOME}\\sample-library\\.nova"`, { shell: 'cmd.exe' }).toString()) } catch (e) { console.log('none') }
process.exit(0)
