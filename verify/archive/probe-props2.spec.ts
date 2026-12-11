// 探针 2（Q5 诊断）：show_props_top 预置 true（fs 种子）→ 冷启动直开笔记 → PropsBar 应在。
// 验证 boot 读取路径；用后归档 verify/archive/。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure } from './helpers'

const PORT = 9416

test('show_props_top 冷启动：设置文件种子 → 开笔记即见属性条', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('probe-props2')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/属性笔记.md`, '---\ntitle: 属性笔记\nstatus: draft\n---\n\n# 属性笔记\n\n正文。\n')
  writeHomeConfig(home, VAULT, { show_props_top: true })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`[...document.querySelectorAll('[data-row]')].find(r => r.textContent?.includes('属性笔记'))?.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await sleep(1000)
    const shown = await until(page, `!!document.querySelector('[aria-label="文档属性"]')`, 8000, 300)
    console.log('PROBE2 cold-boot PropsBar =', shown)
    // 右槽「属性」组件态：开关开着时应仍是可编辑的 PropsSection（不再是无操作提示）
    const hasSlotBtn = await page.evaluate(`[...document.querySelectorAll('button')].some(b => (b.getAttribute('aria-label') ?? '') === '属性' || (b.textContent ?? '').trim() === '属性')`)
    console.log('PROBE2 docpanel props button exists =', hasSlotBtn)
    expect(shown, '冷启动属性条直接呈现（boot 读取路径通）').toBeTruthy()
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
