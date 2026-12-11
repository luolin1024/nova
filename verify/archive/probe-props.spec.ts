// 探针（Q5 诊断）：show_props_top 配置不生效——写路径与渲染链路取证。
// 用后归档 verify/archive/。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure } from './helpers'

const PORT = 9415

test('show_props_top 诊断：设置写入 → fs 直读 → PropsBar 渲染', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('probe-props')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/属性笔记.md`, '---\ntitle: 属性笔记\nstatus: draft\n---\n\n# 属性笔记\n\n正文。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 打开笔记（frontmatter 齐全）→ 先记「开关关」时无 PropsBar
    await page.evaluate(`[...document.querySelectorAll('[data-row]')].find(r => r.textContent?.includes('属性笔记'))?.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await sleep(800) // getNoteInfo 异步
    const before = await page.evaluate(`!!document.querySelector('[aria-label="文档属性"]')`)
    console.log('PROBE before-toggle PropsBar =', before)
    // 设置 → 编辑器 → 勾选「在文档顶部显示属性」
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '') === '设置（Ctrl+,）')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '编辑器')?.click()`)
    await until(page, `!!document.querySelector('#\\\\\\\\31 \\\\:-props-top, [id$="-props-top"]')`, 8000, 300).catch(() => {})
    const box = await page.evaluate(`(() => { const el = [...document.querySelectorAll('input[type="checkbox"]')].find(i => i.id.endsWith('-props-top')); if (!el) return 'missing'; el.click(); return el.checked })()`)
    console.log('PROBE checkbox =', box)
    await sleep(1200) // 落盘
    const onDisk = fs.readFileSync(`${home}/settings.json`, 'utf8')
    console.log('PROBE settings.json show_props_top =', /"show_props_top":\s*(true|false)/.exec(onDisk)?.[1] ?? 'ABSENT')
    // 关设置后看 PropsBar
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(800)
    const after = await until(page, `!!document.querySelector('[aria-label="文档属性"]')`, 6000, 300)
    console.log('PROBE after-toggle PropsBar =', after)
    // 内存态直查（React 不可达，看 DOM + 再开设置看勾选态）
    const recheck = await page.evaluate(`(() => { const el = [...document.querySelectorAll('input[type="checkbox"]')].find(i => i.id.endsWith('-props-top')); return el ? el.checked : 'gone' })()`)
    console.log('PROBE reopen checkbox state =', recheck)
    expect(after, '开启后 PropsBar 呈现').toBeTruthy()
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
