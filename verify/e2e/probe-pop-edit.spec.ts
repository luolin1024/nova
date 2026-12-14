// 一次性诊断探针（主 Agent 夜间排障用，定案即删）：复刻 s34 T-113① 前置步骤，
// 逐步读编辑卡片按钮的 React 活性与 popover 状态。
import fs from 'node:fs'

import { test } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep } from './helpers'

const PORT = 9441
const FIXTURE_HOST = 'fixture.nova-e2e.invalid'

test('probe 编辑卡片 popover', async ({}, testInfo) => {
  test.setTimeout(180_000)
  const { home, userdata, dir } = stage('probe-pop')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n探针。\n')
  await sleep(1200)
  writeHomeConfig(home, VAULT)

  const app = await launchApp(PORT, home, userdata, {}, [`--ignore-certificate-errors`])
  const { page } = app
  await dismissConsent(page)
  await sleep(1500)
  // 复刻 s34 第 181 行：先切知识库模式
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"], [aria-label="知识库"]')?.click()`)
  await until(page, `!!document.querySelector('[aria-label="主页视图"]')`, 30000, 400)
  await sleep(1500)
  const steps: unknown[] = []
  steps.push(await page.evaluate(`(() => {
    const btns = [...document.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '编辑卡片')
    return btns.map(b => ({
      expanded: b.getAttribute('aria-expanded'),
      disabled: b.disabled,
      connected: b.isConnected,
      inHome: !!b.closest('[aria-label="主页视图"]'),
      rect: (() => { const r = b.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] })(),
    }))
  })()`))
  await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '编辑卡片')?.click()`)
  await sleep(600)
  steps.push(await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '编辑卡片')
    return {
      expandedAfter: btn?.getAttribute('aria-expanded'),
      popover: !!document.querySelector('[aria-label="卡片显隐与排序"]'),
      overlays: [...document.querySelectorAll('.fixed.inset-0')].length,
      homeViews: document.querySelectorAll('[aria-label="主页视图"]').length,
    }
  })()`))
  console.log('[PROBE-STEPS]', JSON.stringify(steps, null, 1))
  await stopAll()
})
