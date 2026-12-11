// 探针（verify/archive 归档位）：s11 两次 setupProject 序列复现——第二趟「新建项目」输入挂载后
// 视图整体消失的瞬间取证（50ms 采样 + MutationObserver）。
// 运行：cd app && node node_modules/playwright/cli.js test --config ../verify/e2e/playwright.config.ts probe-s11-two
import fs from 'node:fs'
import { test } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, clickButton, sleep } from '../e2e/helpers'

const PORT = 9415

test('probe s11 two setupProject passes', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('probe-s11-two')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/网关联调种子.md`, '# 网关联调种子\n\n网关联调的种子笔记。\n')
  writeHomeConfig(home, VAULT)
  fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: 'http://127.0.0.1:18697/v1', chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 第一趟：建项目（照抄 setupProject 数据面）
    await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]') ? true : document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
    await clickButton(page, '新建项目')
    await until(page, `!!document.querySelector('[aria-label="项目名称"]')`, 15000, 300)
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="项目名称"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '网关联调')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '创建')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    console.log('P1-DETAIL-OK')

    // 第二趟：openProjects 早退（视图已开）→ 新建项目 → 输入挂载后观察消失瞬间
    await page.evaluate(`(() => {
      window.__tl = []
      const snap = () => JSON.stringify({ view: !!document.querySelector('[aria-label="项目视图"]'), input: !!document.querySelector('[aria-label="项目名称"]'), detail: !!document.querySelector('[aria-label="项目详情"]'), newBtn: [...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '新建项目') })
      window.__tl.push('base ' + snap())
      window.__timer = setInterval(() => {
        const s = snap()
        if (s !== window.__tl[window.__tl.length - 1]) window.__tl.push(s)
      }, 50)
    })()`)
    await clickButton(page, '新建项目')
    const appeared = await until(page, `!!document.querySelector('[aria-label="项目名称"]')`, 15000, 300)
    console.log('P2-INPUT:', String(appeared))
    await sleep(800)
    const tl = await page.evaluate(`(() => { clearInterval(window.__timer); return JSON.stringify(window.__tl) })()`)
    console.log('TL:', tl)
    const body = await page.evaluate(`document.body.innerText.slice(0, 100).replace(/\\n/g, ' | ')`)
    console.log('BODY:', body)
  } finally {
    await stopAll(app)
  }
})
