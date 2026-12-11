// 探针（verify/archive 归档位）：s11 项目视图自动关闭瞬间取证——50ms 采样视图/输入/编辑器/
// 欢迎屏/toast 状态，抓 close 前后帧判定关闭路径（openPluginView(null) vs root 翻转 vs 模式切换）。
// 运行：cd app && node node_modules/playwright/cli.js test --config ../verify/e2e/playwright.config.ts probe-s11-close
import fs from 'node:fs'
import { test } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, clickButton, sleep } from '../e2e/helpers'

const PORT = 9414

test('probe s11 view close instant', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const { home, userdata, dir } = stage('probe-s11-close')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/网关联调种子.md`, '# 网关联调种子\n\n网关联调的种子笔记。\n')
  writeHomeConfig(home, VAULT)
  fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: 'http://127.0.0.1:18698/v1', chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 项目视图挂载点装 MutationObserver：抓 overlay 卸载瞬间 + 50ms 采样状态流
    await page.evaluate(`(() => {
      window.__tl = []
      const snap = t => ({ t, view: !!document.querySelector('[aria-label="项目视图"]'), input: !!document.querySelector('[aria-label="项目名称"]'), prose: !!document.querySelector('.ProseMirror'), rail: [...document.querySelectorAll('[aria-label="工作模式"] button[aria-pressed="true"]')].map(b => b.getAttribute('aria-label')).join(','), toast: document.querySelector('[role="status"]')?.textContent?.slice(0, 40) ?? '' })
      window.__tl.push(snap('init'))
      window.__timer = setInterval(() => {
        const s = snap('t')
        const last = window.__tl[window.__tl.length - 1]
        if (s.view !== last.view || s.rail !== last.rail) window.__tl.push(s)
      }, 50)
      const root = document.querySelector('#root') || document.body
      new MutationObserver(() => {
        if (!document.querySelector('[aria-label="项目视图"]') && window.__tl.some(x => x.view)) {
          window.__tl.push(snap('REMOVED'))
          clearInterval(window.__timer)
        }
      }).observe(root, { childList: true, subtree: true })
    })()`)
    await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]') ? true : document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
    await clickButton(page, '新建项目')
    await until(page, `!!document.querySelector('[aria-label="项目名称"]')`, 15000, 300)
    await sleep(1500)
    const tl = await page.evaluate(`(() => { clearInterval(window.__timer); return JSON.stringify(window.__tl) })()`)
    console.log('TL:', tl)
    const body = await page.evaluate(`document.body.innerText.slice(0, 160).replace(/\\n/g, ' | ')`)
    console.log('BODY:', body)
  } finally {
    await stopAll(app)
  }
})
