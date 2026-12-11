// 探针（临时，面板四件批 2026-12-10；用毕归档 verify/archive/）：
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, writeHomeConfig, sleep, shot, attachOnFailure, dismissConsent } from './helpers'

const PORT = 9412

test('面板四件证据：局部图一次渲染/设置全页/搜索无框输入/图谱top5筛选', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('probe-panels')
  const VAULT = `${dir}/vault`
  // 9 目录互链笔记 → ≥7 簇（top5 常驻 + 筛选下拉必有条目；散列碰撞也有余量）
  const folders = ['pages', 'journal', 'projects', 'areas', 'archive', 'refs', 'inbox', 'docs', 'notes']
  folders.forEach((f, i) => {
    fs.mkdirSync(`${VAULT}/${f}`, { recursive: true })
    const n1 = folders[(i + 1) % folders.length]
    const n2 = folders[(i + 2) % folders.length]
    fs.writeFileSync(`${VAULT}/${f}/${f}笔记.md`, `# ${f}笔记\n\n${f}的内容，链接 [[${n1}笔记]] 与 [[${n2}笔记]]。\n`)
  })
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    // 首启遥测同意弹窗：等到出现再放行（缺失 = 已预置同意，直接过）
    await until(page, `!!document.querySelector('[aria-labelledby="nova-consent-title"]')`, 8000, 300)
    await dismissConsent(page)
    // 索引就绪：get_graph 节点数 ≥ 9
    const nodes = await until<number>(
      page,
      `window.__TAURI_INTERNALS__.invoke('get_graph', { root: ${JSON.stringify(VAULT)} }).then(g => g.nodes.length >= 9 ? g.nodes.length : null)`,
      60000,
      1000,
    )
    expect(Number(nodes), '图谱索引就绪（9 篇）').toBeGreaterThanOrEqual(9)

    // ---- ① 局部图谱一次渲染 ----
    await page.evaluate(`(() => {
      const row = document.querySelector('[data-row][data-path="pages/pages笔记.md"] [role="treeitem"]')
      row?.click()
      return !!row
    })()`)
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('pages的内容')`, 15000, 300)
    for (let round = 0; round < 3; round++) {
      await page.evaluate(`(() => {
        const panel = document.querySelector('[aria-label="文档面板"]')
        ;[...panel.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '局部图谱')?.click()
        return true
      })()`)
      const ready = await until(page, `(() => {
        const host = document.querySelector('.nova-local-graph')
        return host && !host.classList.contains('hidden') && host.children.length > 0 ? 'ready' : null
      })()`, 10000, 400)
      if (ready) break
    }
    expect(await page.evaluate(`(() => {
      const host = document.querySelector('.nova-local-graph')
      window.__lgC = host?.querySelector('canvas') ?? null
      return !!window.__lgC
    })()`), '局部图 canvas 在位').toBeTruthy()
    // 编辑 + 保存（会触发 App 重渲染）：canvas 必须同一节点（引擎未重建 = 零重渲染）
    await page.evaluate(`document.querySelector('.ProseMirror').focus()`)
    await page.keyboard.type('追加一句验证保存不重建图谱。')
    await page.keyboard.press('Control+s')
    await sleep(1200)
    const same = await page.evaluate(`window.__lgC === document.querySelector('.nova-local-graph canvas') && !!window.__lgC?.isConnected`)
    expect(same, '保存后局部图 canvas 同一节点（编辑/保存零重建）').toBe(true)
    await shot(page, 'panel-localgraph-once')

    // ---- ② 设置全页覆盖层 ----
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    const full = await page.evaluate(`(() => {
      const d = document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')
      const r = d?.getBoundingClientRect()
      return !!r && r.width >= innerWidth - 2 && r.height >= innerHeight - 2
    })()`)
    expect(full, '设置占满内容区（全页覆盖层，非弹窗框）').toBe(true)
    await shot(page, 'panel-settings-fullpage')
    await page.keyboard.press('Escape')
    await until(page, `!document.querySelector('[aria-label="设置分组"]')`, 5000, 200)

    // ---- ③ 搜索无框输入 ----
    await page.evaluate(`document.querySelector('[aria-label="全局搜索（Ctrl+K）"]')?.click()`)
    await until(page, `!!document.querySelector('[role="dialog"][aria-label="全局搜索"] input')`, 15000, 300)
    const naked = await page.evaluate(`(() => {
      const input = document.querySelector('[role="dialog"][aria-label="全局搜索"] input')
      const cs = getComputedStyle(input)
      return cs.borderTopWidth === '0px' && cs.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(cs.fontSize) >= 17
    })()`)
    expect(naked, '搜索输入无框无底、大字号（Notion 式）').toBe(true)
    await page.evaluate(`(() => {
      const input = document.querySelector('[role="dialog"][aria-label="全局搜索"] input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '笔记')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await until(page, `!!document.querySelector('[role="dialog"][aria-label="全局搜索"] mark')`, 15000, 400)
    await shot(page, 'panel-search-notion')
    await page.keyboard.press('Escape')
    await until(page, `!document.querySelector('[role="dialog"][aria-label="全局搜索"]')`, 5000, 200)

    // ---- ④ 图谱 top5 + 筛选 + 窄窗图标化 ----
    await page.keyboard.press('Control+g')
    await until(page, `!!document.querySelector('[aria-label="知识图谱"]')`, 15000, 300)
    const chips = await until<number>(page, `(() => {
      const g = document.querySelector('[aria-label="知识图谱"]')
      return g ? [...g.querySelectorAll('button')].filter(b => b.querySelector('span[aria-hidden]') && b.textContent.trim() !== '孤岛').length : null
    })()`, 10000, 300)
    expect(Number(chips), '簇 chip ≤ 5（top5 按节点数）').toBeLessThanOrEqual(5)
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="知识图谱"] button')].some(b => (b.textContent ?? '').trim().startsWith('筛选'))`), '「筛选」下拉在位').toBe(true)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="知识图谱"] button')].find(b => (b.textContent ?? '').trim().startsWith('筛选'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="其余分组筛选"]')`, 5000, 200)
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="其余分组筛选"] button').length`), '下拉含 top5 之外的分组').toBeGreaterThan(0)
    await shot(page, 'panel-graph-top5-filter')
    // 窄窗：chip 文字图标化（色点即簇）；筛选下拉保持展开一并入镜
    try {
      await page.setViewportSize({ width: 900, height: 760 })
      await sleep(400)
      const iconified = await page.evaluate(`(() => {
        const g = document.querySelector('[aria-label="知识图谱"]')
        const label = [...g.querySelectorAll('button span')].find(s => s.textContent.includes('笔记'))
        return innerWidth <= 910 && (!label || getComputedStyle(label).display === 'none')
      })()`)
      expect(iconified, '窄窗 chip 文字隐藏（图标化）').toBe(true)
      await shot(page, 'panel-graph-narrow-iconified')
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {})
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
