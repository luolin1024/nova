// 探针 v2：隔离 userData → 开 AI 面板 → 等 modal → dump role 查询与 DOM 查询
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

try { fs.rmSync(path.join(process.env.APPDATA ?? '', 'nova-desktop'), { recursive: true, force: true }) } catch {}

const app = await _electron.launch({
  args: ['.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
const win = await app.firstWindow()
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 60000 })
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await win.getByRole('button', { name: 'AI助手' }).click()
await win.locator('section[aria-label="会话"], aside[aria-label="AI 坞"]').waitFor({ state: 'visible', timeout: 5000 })
for (let i = 0; i < 8; i++) {
  await new Promise(r => setTimeout(r, 1000))
  const domBtns = await win.evaluate(() => [...document.querySelectorAll('button')].map(b => b.textContent.trim()).filter(t => t.includes('暂不')))
  const roleCnt = await win.getByRole('button', { name: /暂不/ }).count()
  const dlgCnt = await win.locator('[aria-labelledby="nova-embed-title"]').count()
  console.log(`t+${i}s roleMatch=${roleCnt} embedDlg=${dlgCnt} dom=(${domBtns.join(' | ')})`)
  if (domBtns.length > 0) {
    // 有 DOM 按钮：尝试按 role 等待并抓真实报错
    try {
      await win.getByRole('button', { name: /暂不/ }).waitFor({ state: 'visible', timeout: 3000 })
      console.log('role waitFor OK')
    } catch (e) { console.log(`role waitFor ERR: ${String(e).split('\n').slice(0, 6).join(' ~ ')}`) }
    const viaText = win.locator('button', { hasText: '暂不' }).first()
    console.log(`text locator visible=${await viaText.isVisible().catch(e => 'ERR')}`)
    await viaText.click({ timeout: 5000 }).then(() => console.log('clicked viaText OK')).catch(e => console.log(`click ERR: ${String(e).split('\n')[0]}`))
    await new Promise(r => setTimeout(r, 800))
    console.log(`after click, embedDlg=${await win.locator('[aria-labelledby="nova-embed-title"]').count()}`)
    break
  }
}
await app.close()
process.exit(0)
