// 一次性探针（SettingsDialog projects_folder 行真机冒烟）：设置→文件与链接→改值→保存→盘上 settings.json 核对；定位后归档
import fs from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import { stage, launchApp, stopAll, until, waitMounted, sleep, shot } from './helpers'

const PORT = 9420

test('probe: settings projects_folder 行', async () => {
  test.setTimeout(120_000)
  const { home, userdata, dir } = stage('probe-projsettings')
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/projects`, { recursive: true })
  fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
  const app = await launchApp(PORT, home, userdata)
  const page: Page = app.page
  try {
    await waitMounted(page)
    await until(page, `!!document.querySelector('.ProseMirror')`, 20000, 100)
    // 设置 → 文件与链接
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label*="设置"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[role="dialog"]')`), '设置弹窗打开').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    // 行存在且缺省值 projects（placeholder=projects 即项目文件夹行）
    expect(await until(page, `[...document.querySelectorAll('[role="dialog"] input')].some(i => i.placeholder === 'projects')`), '项目文件夹行在设置页').toBeTruthy()
    // 改值 → 保存 → 盘上核对（保存是异步 invoke，轮询读盘）
    await page.evaluate(`(() => {
      const input = [...document.querySelectorAll('[role="dialog"] input')].find(i => i.placeholder === 'projects')
      if (!input) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'wiki/项目')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    let folder: string | undefined
    for (let i = 0; i < 30; i++) {
      await sleep(300)
      try {
        const saved: unknown = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
        if (saved && typeof saved === 'object' && 'projects_folder' in saved) folder = String((saved as Record<string, unknown>).projects_folder)
        if (folder === 'wiki/项目') break
      } catch {}
    }
    console.log(`PROBE saved projects_folder: ${JSON.stringify(folder)}`)
    expect(folder, '盘上 settings.json projects_folder 已更新').toBe('wiki/项目')
    await shot(page, 'settings-projects-folder.png')
  } finally {
    await stopAll()
  }
})
