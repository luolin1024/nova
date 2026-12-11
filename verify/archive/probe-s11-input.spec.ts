// 探针：s11 setupProject 项目名称输入 Illegal invocation 取证
import fs from 'node:fs'
import { test } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, clickButton } from './helpers'

const PORT = 9413

test('probe s11 input', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const { home, userdata, dir } = stage('probe-s11')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/网关联调种子.md`, '# 网关联调种子\n\n网关联调的种子笔记。\n')
  writeHomeConfig(home, VAULT)
  fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: 'http://127.0.0.1:18699/v1', chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]') ? true : document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
    await clickButton(page, '新建项目')
    const diag1 = await page.evaluate(`(() => {
      const els = document.querySelectorAll('[aria-label="项目名称"]')
      const input = document.querySelector('[aria-label="项目名称"]')
      return JSON.stringify({ count: els.length, tag: input?.tagName, isInput: input instanceof HTMLInputElement, connected: input?.isConnected, proto: input ? Object.getPrototypeOf(input)?.constructor?.name : null })
    })()`)
    console.log('DIAG1:', diag1)
    const r = await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="项目名称"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      try { setter.call(input, '网关联调'); return 'ok' } catch (e) { return 'ERR:' + String(e) + ' input=' + !!input + ' tag=' + input?.tagName }
    })()`)
    console.log('SETTER:', r)
  } finally {
    await stopAll(app)
  }
})
