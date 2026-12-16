// 场景三（搜索与图谱）：全局搜索命中中文词 → <mark> 命中高亮 → 打开命中笔记 →
// 全局图谱节点数>0 → 文档面板局部图渲染。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, writeHomeConfig, sleep, attachOnFailure } from './helpers'

const PORT = 9403

test('全文搜索命中高亮并打开，全局/局部图谱渲染', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('s3')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/中国茶文化.md`, '# 中国茶文化\n\n武夷山岩茶是乌龙茶的代表，产自福建武夷山。\n')
  fs.writeFileSync(`${VAULT}/pages/旅行笔记.md`, '# 旅行笔记\n\n明年想去武夷山看茶园，路线参考 [[中国茶文化]]。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    // 索引就绪的功能性等待：状态栏文字在后台索引期间会短暂显示就绪，FTS 真命中才算数
    const ftsReady = await until<number>(page, `window.__TAURI_INTERNALS__.invoke('search', { root: ${JSON.stringify(VAULT)}, query: '武夷山' }).then(r => r.length >= 2 ? r.length : null)`, 60000, 1000)
    expect(Number(ftsReady), 'FTS 索引就绪（两篇命中）').toBeGreaterThanOrEqual(2)
    // 全局搜索（T-148 单一入口：Ctrl+Shift+F / Ctrl+K / Ctrl+O 同开命令面板，同一条 FTS 通道）
    await page.keyboard.press('Control+Shift+F')
    const palette = await until(page, `!!document.querySelector('[role="combobox"]')`, 10000, 300)
    expect(palette, '命令面板/搜索打开').toBeTruthy()
    await page.evaluate(`(() => {
      const input = document.querySelector('[role="combobox"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '武夷山')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    // 命中行 + <mark> 高亮（中文分词形态下 mark 标出的是查询词的词元片段，如「武夷」）
    const mark = await until(page, `(() => { const m = document.querySelector('[aria-label="结果"] mark'); return m ? m.textContent : null })()`, 15000, 300)
    expect(String(mark), '命中高亮 mark 标出查询词元').toBeTruthy()
    expect('武夷山'.includes(String(mark)), 'mark 文本属于查询词').toBeTruthy()
    const hits = await until<number>(page, `window.__TAURI_INTERNALS__.invoke('search', { root: ${JSON.stringify(VAULT)}, query: '武夷山' }).then(r => r.length)`, 15000, 400)
    expect(Number(hits), '全文搜索命中两篇中文笔记').toBeGreaterThanOrEqual(2)
    // 打开命中笔记
    await page.evaluate(`[...document.querySelectorAll('[aria-label="结果"] [role="option"]')].find(o => o.textContent.includes('中国茶文化'))?.click()`)
    const opened = await until(page, `document.querySelector('.ProseMirror').textContent.includes('武夷山岩茶')`, 15000, 300)
    expect(opened, '命中笔记已在编辑器打开').toBeTruthy()
    // 全局图谱（Ctrl+G）
    await page.keyboard.press('Control+g')
    const graph = await until(page, `!!document.querySelector('[aria-label="知识图谱"]')`, 15000, 300)
    expect(graph, '全局图谱打开').toBeTruthy()
    // 节点数>0：图谱头部统计「N 篇 · M 簇」（画布模式下节点列表不渲染，统计行恒在）
    const stat = await until(page, `(() => {
      const g = document.querySelector('[aria-label="知识图谱"]')
      const m = (g?.innerText ?? '').match(/(\\d+) 篇/)
      return m ? Number(m[1]) : null
    })()`, 20000, 500)
    expect(Number(stat), '图谱节点数>0').toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    // 局部图（文档面板芯片）：切到有出链的笔记再展开（无邻接笔记的局部图是空态文案）
    await page.evaluate(`(() => {
      const row = document.querySelector('[data-row][data-path="pages/旅行笔记.md"] [role="treeitem"]')
      row?.click()
      return !!row
    })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('想去武夷山看茶园')`, 15000, 300)
    let localReady: string | null = null
    for (let round = 0; round < 3 && !localReady; round++) {
      await page.evaluate(`(() => {
        const panel = document.querySelector('[aria-label="文档面板"]')
        ;[...panel.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '局部图谱')?.click()
        return true
      })()`)
      localReady = await until(page, `(() => {
        const host = document.querySelector('.nova-local-graph')
        return host && !host.classList.contains('hidden') && host.children.length > 0 ? 'ready' : null
      })()`, 10000, 400)
    }
    expect(localReady, '局部图引擎渲染出画布').toBe('ready')
    await sleep(500)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
