// 场景十四（插件生命周期，33-插件规范 §4/§5 + ADR-056/057，W-P1/W-P2）：
// official.projects 停用 → 顶级视图与导航/命令面板入口摘除（正在看则切回知识库）、V13 表数据完好 →
// 重新启用 → 视图与数据完整回归。启停随 settings.json 落盘（只存停用项，缺省=启用）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, clickButton, attachOnFailure, shot } from './helpers'

const PORT = 9414
const PROJECT = '索引重构'
const DOC_TITLE = '增量索引原理'

/** 打开项目视图（顶栏贡献图标 → 项目卡「打开视图」） */
async function openProjects(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]').click()`)
  const ok = await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
  expect(ok, '项目视图打开（顶栏贡献图标直达）').toBeTruthy()
}

/** 打开设置 → 插件组（官方插件行带 data-plugin-id） */
async function openPluginsSettings(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
  const group = await until(
    page,
    `[...document.querySelectorAll('[aria-label="设置分组"] button')].some(b => (b.textContent ?? '').trim() === '插件') ? 'ok' : null`,
    15000,
    300,
  )
  expect(group, '设置分组导航就绪').toBe('ok')
  await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '插件')?.click()`)
  const row = await until(page, `!!document.querySelector('[data-plugin-id="official.projects"]')`, 15000, 300)
  expect(row, '官方插件行可见').toBeTruthy()
}

/** 官方插件启停：点击勾选框翻转（返回点击前的 checked 态） */
const officialToggle = (page: import('@playwright/test').Page, id: string) =>
  page.evaluate(
    `(() => {
      const box = document.querySelector('[data-plugin-id=${JSON.stringify(id)}] input[type="checkbox"]')
      if (!box) return null
      const before = box.checked
      box.click()
      return before
    })()`,
  )

/** 关闭设置对话框：作用域限定在含「设置分组」的 dialog 里（裸查 [aria-label="关闭"] 会命中标题栏的窗口关闭钮） */
const closeSettings = (page: import('@playwright/test').Page) =>
  page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)

/** settings.json 里的启停表落成期望值（轮询：保存走 IPC 异步；其他保存也会把空表写盘，必须按值等待） */
async function persistedToggles(home: string, want: Record<string, boolean>, ms = 15000): Promise<Record<string, boolean>> {
  for (let t = 0; t < ms; t += 300) {
    try {
      const settings = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
      if (JSON.stringify(settings.official_plugins ?? {}) === JSON.stringify(want)) return settings.official_plugins
    } catch {}
    await new Promise(r => setTimeout(r, 300))
  }
  throw new Error(`settings.json 的 official_plugins 未落成 ${JSON.stringify(want)}`)
}

test('s14 插件生命周期：停用 official.projects→视图摘除+数据完好→重新启用→完整回归', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s14')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/${DOC_TITLE}.md`, `# ${DOC_TITLE}\n\n增量索引只重算变化的文件。\n`)
  writeHomeConfig(home, VAULT)

  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- bundled 默认启用：贡献图标在位（AC s23.5 反转：顶栏贡献图标 + 四模式同级）----
    const railOk = await until(page, `!!document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')`, 15000, 300)
    expect(railOk, '默认启用：项目贡献图标在位').toBeTruthy()

    // ---- 建项目（停用前先有数据）----
    await openProjects(page)
    await clickButton(page, '新建项目')
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="项目名称"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(PROJECT)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`,
    )
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '创建')?.click()`)
    const detail = await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    expect(detail, '项目详情页打开').toBeTruthy()

    // ---- 官方插件行：三件齐（名称/版本/权限清单展示）----
    await openPluginsSettings(page)
    const rows = await page.evaluate(
      `['official.projects', 'official.automation', 'official.learning'].map(id => {
        const row = document.querySelector('[data-plugin-id="' + id + '"]')
        return row ? { id, checked: row.querySelector('input[type="checkbox"]').checked, text: row.textContent } : null
      })`,
    )
    for (const r of rows as ({ id: string; checked: boolean; text: string } | null)[]) {
      expect(r, `${r?.id} 行在`).toBeTruthy()
      expect(r!.checked, `${r!.id} 默认启用`).toBe(true)
      expect(r!.text).toContain('v1.0.0')
      expect(r!.text).toContain('官方')
      expect(r!.text).toContain('权限：')
    }
    await shot(page, 's14-plugin-settings')

    // ---- 停用 official.projects（当前正在项目视图：应切回知识库）----
    expect(await officialToggle(page, 'official.projects'), '停用前行是勾选态').toBe(true)
    const toggles = await persistedToggles(home, { 'official.projects': false })
    expect(toggles, 'settings.json 只落停用项').toEqual({ 'official.projects': false })
    await closeSettings(page)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)

    // 视图与入口摘除：贡献图标消失（停用即摘除，33 规范 §4 联动）
    const gone = await until(
      page,
      `!document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]') && !document.querySelector('[aria-label="项目视图"]') ? 'ok' : null`,
      15000,
      300,
    )
    expect(gone, '贡献图标与视图摘除').toBe('ok')
    await page.keyboard.press('Control+Shift+F')
    const paletteOpen = await until(page, `!!document.querySelector('[aria-label="命令面板"] input')`, 15000, 300)
    expect(paletteOpen, '命令面板打开').toBeTruthy()
    const noProjectsCmd = await page.evaluate(
      `![...document.querySelectorAll('[aria-label="命令面板"] [role="option"]')].some(b => ['打开项目', '新建项目'].includes((b.textContent ?? '').trim()))`,
    )
    expect(noProjectsCmd, '命令面板项目入口摘除').toBe(true)
    await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)

    // 数据表不动：V13 项目还在（UI 摘除 ≠ 数据删除）
    const projects = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('project_list', { root: ${JSON.stringify(VAULT)} })`,
    )) as { name: string }[]
    expect(projects.map(p => p.name), '停用后数据表完好').toEqual([PROJECT])
    await shot(page, 's14-disabled')

    // ---- 重新启用：视图回归、数据完整 ----
    await openPluginsSettings(page)
    expect(await officialToggle(page, 'official.projects'), '启用前行是未勾选态').toBe(false)
    expect(await persistedToggles(home, {}), '重新启用：落盘的停用项摘除').toEqual({})
    await closeSettings(page)
    const back = await until(page, `!!document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')`, 15000, 300)
    expect(back, '重新启用：贡献图标回归').toBeTruthy()
    expect(fs.readFileSync(`${home}/settings.json`, 'utf8')).not.toContain('official.projects')

    // ---- B4 信任边界（阶段 3 终验 CR-1）：renderer 直调壳内部命令（__ 前缀）必须被拒 ----
    const denied = await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('__grant_open', { root: 'C:/evil' }).then(() => 'no', e => String(e))`,
    )
    expect(String(denied), 'renderer 调 __grant_open 被拒（壳内部命令不达 sidecar）').toContain('forbidden')
    expect(
      await page.evaluate(
        `window.__TAURI_INTERNALS__.invoke('__bootstrap', {}).then(() => 'no', e => String(e))`,
      ),
      'renderer 调 __bootstrap 同被拒',
    ).toContain('forbidden')

    await openProjects(page)
    const card = await until(
      page,
      `[...document.querySelectorAll('[aria-label="项目视图"] li button')].some(b => b.textContent.includes(${JSON.stringify(PROJECT)})) ? 'ok' : null`,
      15000,
      300,
    )
    expect(card, '项目卡片回归（数据完整）').toBe('ok')
    await page.evaluate(
      `(() => {
        const card = [...document.querySelectorAll('[aria-label="项目视图"] li button')].find(b => b.textContent.includes(${JSON.stringify(PROJECT)}))
        card?.click()
        return !!card
      })()`,
    )
    const detailAgain = await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    expect(detailAgain, '重进项目详情').toBeTruthy()
    await shot(page, 's14-re-enabled')

    // 命令面板项目命令回归（当前在项目视图：Projects 命令显示为「打开知识库视图」，按「项目」过滤看「新建项目」）
    await page.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await page.keyboard.press('Control+Shift+F')
    const paletteBack = await until(page, `!!document.querySelector('[aria-label="命令面板"] input')`, 15000, 300)
    expect(paletteBack, '命令面板打开').toBeTruthy()
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="命令面板"] input')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '项目')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`,
    )
    const cmdBack = await until(
      page,
      `[...document.querySelectorAll('[aria-label="命令面板"] [role="option"]')].some(b => (b.textContent ?? '').trim() === '新建项目') ? 'ok' : null`,
      15000,
      300,
    )
    expect(cmdBack, '命令面板项目命令回归').toBe('ok')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
