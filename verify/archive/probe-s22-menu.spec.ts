// 探针：s22 右键菜单步骤最小复现（分享项断言 null）
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, writeHomeConfig, sleep } from './helpers'

const PORT = 9431
const TARGET_NOTE = `# 双链入门\n\n双链用 [[目标]] 书写。\n`

test('probe s22 contextmenu', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const { home, userdata, dir } = stage('probe-s22')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链入门.md`, TARGET_NOTE)
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n读完 [[双链入门]]。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await until(page, `!![...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages/主页.md')`, 15000, 300)
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages/主页.md')
      const info = { rowFound: !!row, treeitem: !!row?.querySelector('[role="treeitem"]'), connected: row?.isConnected }
      window.__probe = info
      row?.querySelector('[role="treeitem"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      return JSON.stringify(info)
    })()`)
    const menu = await until(page, `(() => { const items=[...document.querySelectorAll('[role="menuitem"]')]; return items.length ? items.map(b=>b.textContent).join('|') : null })()`, 8000, 200)
    console.log('PROBE-MENU:', menu ?? 'NO-MENU')
    await expect(true).toBeTruthy()
  } finally {
    await stopAll(app)
  }
})
