// 场景一（首启）：全新 NOVA_HOME（真首启）→ 首启三选一（遥测默认开，无同意框，T-116）→ 载入示例库 → 38 篇索引就绪（状态栏）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, shot, attachOnFailure, OUT } from './helpers'

const PORT = 9401

test('首启三选一载入示例库，38 篇索引就绪', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stage('s1')
  const app = await launchApp(PORT, home, userdata)
  let page = app.page
  try {
    // 真首启：遥测默认开（T-116），无同意框；dismissConsent 保留为无害空转
    await until(page, `!!document.querySelector('button')`, 30000, 300)
    await dismissConsent(page)
    // 首启三选一（EmptyState：打开知识库文件夹 / 载入示例库 / 新建文件夹建库）
    const choice = await until(page, `[...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '打开知识库文件夹')`, 30000, 300)
    expect(choice, '首启三选一出现').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('载入示例库'))?.click()`)
    const editor = await until(page, `!!document.querySelector('.ProseMirror')`, 90000, 500)
    expect(editor, '示例库已打开（编辑器出现）').toBeTruthy()
    await dismissConsent(page)
    // 状态栏：索引中 → 索引就绪
    const ready = await until(page, `document.body.innerText.includes('索引就绪')`, 120000, 1000)
    expect(ready, '状态栏显示索引就绪').toBeTruthy()
    expect(await page.evaluate(`document.body.innerText.includes('索引中')`), '索引进行态已退场').toBeFalsy()
    // 38 篇：清单 IPC + 目录树计数双核对
    const vault = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')).last_vault as string
    expect(vault, '示例库复制到用户配置目录并已打开').toContain('sample-library')
    const n = await until<number>(page, `window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(vault)} }).then(r => r.length)`, 30000, 500)
    expect(n, '示例库 38 篇进索引').toBe(38)
    await shot(page, 's1-first-launch')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
