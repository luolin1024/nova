// 场景三十一（波 C 自动更新，条 17/18）：
// ①不可达端点 → 「检查更新」归「已是最新」，零崩溃（NOVA_UPDATE_ENDPOINT debug 覆盖）
// ②本地 404 服务 → 同容错
// ③自动更新开关关闭 → settings.json auto_update:false 落盘
import http from 'node:http'
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep } from './helpers'

const AI_PORT = 18631
const DEAD_PORT = 1
const NOT_FOUND_PORT = 18632

/** 打开设置「关于」分组并点检查更新 */
async function checkUpdate(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
  await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
  await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '关于')?.click()`)
  await until(page, `document.body.innerText.includes('检查更新')`, 15000, 300)
  await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '检查更新')?.click()`)
}

async function expectUpToDate(page: import('@playwright/test').Page) {
  const note = await until(page, `document.querySelector('[role="dialog"]')?.textContent.includes('已是最新') ? 'ok' : null`, 30000, 500)
  expect(note, '检查失败容错 = 已是最新（零打扰零崩溃）').toBe('ok')
  // 主线程仍可交互：设置分组导航还能点（未冻结）
  await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '外观')?.click()`)
  expect(await until(page, `document.body.innerText.includes('主题')`, 8000, 300), 'UI 未冻结').toBeTruthy()
}

async function launchWith(endpoint: string) {
  const { home, userdata, dir } = stage('s31')
  writeHomeConfig(home, `${dir}/vault`)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })
  const app = await launchApp(9431, home, userdata, { NOVA_UPDATE_ENDPOINT: endpoint })
  await until(app.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
  await dismissConsent(app.page)
  return { app, home }
}

test('s31 自动更新：不可达端点 / 404 容错 + 开关落盘', async ({}, testInfo) => {
  test.setTimeout(420_000)

  // ---- ① 不可达端口 ----
  {
    const { app, home } = await launchWith(`http://127.0.0.1:${DEAD_PORT}/latest.json`)
    try {
      await checkUpdate(app.page)
      await expectUpToDate(app.page)
      const saved = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
      expect(saved.auto_update ?? true, '缺省自动更新 = 开').toBe(true)
    } finally {
      await stopAll(app)
    }
  }

  // ---- ② 本地 404 服务 ----
  {
    const srv = http.createServer((_req, res) => { res.writeHead(404); res.end('not found') })
    await new Promise<void>(r => srv.listen(NOT_FOUND_PORT, '127.0.0.1', r))
    try {
      const { app, home } = await launchWith(`http://127.0.0.1:${NOT_FOUND_PORT}/latest.json`)
      try {
        await checkUpdate(app.page)
        await expectUpToDate(app.page)
        // ---- ③ 开关关闭 → settings.json 落盘（自动更新行在「关于」分组——先切过去，设置中心重构后行不再常驻 DOM）
        await app.page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '关于')?.click()`)
        await until(app.page, `!!document.querySelector('[aria-labelledby$="-update"] button')`, 15000, 300)
        await app.page.evaluate(`[...document.querySelectorAll('[role="dialog"] [aria-labelledby$="-update"] button')].find(b => (b.textContent ?? '').trim() === '关闭')?.click()`)
        await sleep(1000)
        const saved = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
        expect(saved.auto_update, '关闭落盘 auto_update:false').toBe(false)
      } finally {
        await stopAll(app)
      }
    } finally {
      srv.close()
    }
  }
})
