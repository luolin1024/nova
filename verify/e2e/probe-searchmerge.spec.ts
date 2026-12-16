// T-148 探针（搜索合并单入口真机自证）：三键（Ctrl+K / Ctrl+Shift+F / Ctrl+O）全开命令面板、
// mtime 区间筛选生效、打开命中笔记定位到命中词、-排除 / "短语" 生效。
// 隔离口径：本 spec 自带 stage 隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER / CDP 9416，
// 零真实凭据、零常驻 QA 实例（nova-core.exe 为常驻缓存二进制，按仓库规则 6 允许）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, writeHomeConfig, attachOnFailure, type App } from './helpers'

const PORT = 9416

const PAL = `[role="dialog"][aria-label="命令面板"]`
const setQuery = (q: string) => `(() => {
  const input = document.querySelector('${PAL} input')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(input, ${JSON.stringify(q)})
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`
// 行标题（首 span）：断言按标题匹配——行 detail 摘要里本来就含查询词片段，
// 整行子串匹配会把「茶经」行摘要里的「乌龙茶」误当命中行
const rowTexts = `[...document.querySelectorAll('${PAL} [role="option"]')]
  .map(o => o.querySelector('span')?.textContent ?? '')
  .filter(t => !t.includes('语义'))`

async function waitFts(app: App, vault: string, query: string, min: number) {
  const n = await until<number>(app.page, `window.__TAURI_INTERNALS__.invoke('search', { root: ${JSON.stringify(vault)}, query: ${JSON.stringify(query)} }).then(r => r.length >= ${min} ? r.length : null)`, 60000, 1000)
  expect(Number(n), `FTS 就绪（${query} ≥${min}）`).toBeGreaterThanOrEqual(min)
}

test('三键单入口 + mtime 筛选 + 命中词定位 + -排除/"短语"', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('searchmerge')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/茶经.md`, '# 茶经\n\n武夷山岩茶是乌龙茶的代表，产自福建武夷山。\n')
  fs.writeFileSync(`${VAULT}/pages/旅行.md`, '# 旅行\n\n明年想去武夷山看茶园。\n')
  fs.writeFileSync(`${VAULT}/pages/乌龙.md`, '# 乌龙\n\n乌龙茶与武夷山的故事。\n')
  // 旧文件：mtime 钳到 2020-01-05（mtime 筛选数据源）
  fs.utimesSync(`${VAULT}/pages/茶经.md`, new Date(2020, 0, 5, 12, 0, 0), new Date(2020, 0, 5, 12, 0, 0))
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const { page } = app
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await waitFts(app, VAULT, '武夷山', 3)
    await waitFts(app, VAULT, '岩茶', 1)

    // 断言完整期望态（含 ban 不在）：旧查询的行在 React 重渲染/新结果在途前可能残留，
    // 只等 want 出现会把陈旧行集当快照（ban 必须缺席才接受，逼出收敛后的行集）
    const expectRows = async (query: string, want: string[], ban: string[]) => {
      const snap = await until<string>(
        page,
        `(() => {
          const r = ${rowTexts}; const s = JSON.stringify(r)
          return r.length && ${JSON.stringify(want)}.every(w => s.includes(w)) && ${JSON.stringify(ban)}.every(b => !s.includes(b)) ? s : null
        })()`,
        15000, 300,
      )
      if (!snap) {
        const raw = await page.evaluate(`[...document.querySelectorAll('${PAL} [role="option"]')].map(o => o.textContent)`)
        const val = await page.evaluate(`document.querySelector('${PAL} input')?.value`)
        console.log('DUMP', query, 'input=', val, 'rows=', JSON.stringify(raw))
      }
      expect(snap, `查询「${query}」行集应含 ${JSON.stringify(want)}、不含 ${JSON.stringify(ban)}（超时实得 ${snap}）`).toBeTruthy()
    }
    const paletteOpen = async (key: string) => {
      await page.keyboard.press(key)
      const ok = await until(page, `!!document.querySelector('${PAL} input')`, 15000, 300)
      expect(ok, `${key} 打开命令面板`).toBeTruthy()
      await page.keyboard.press('Escape')
      await until(page, `!document.querySelector('${PAL}')`, 5000, 200)
    }

    // 门 1：三键全进命令面板（T-148 单一入口）
    await paletteOpen('Control+k')
    await paletteOpen('Control+Shift+f')
    await paletteOpen('Control+o')

    // 门 2：mtime 区间（since:/until: 闭区间；旧茶经=2020-01-05，其余=今天）
    await page.keyboard.press('Control+k')
    await until(page, `!!document.querySelector('${PAL} input')`, 15000, 300)
    await page.evaluate(setQuery('武夷山 until:2020-06-30'))
    await expectRows('武夷山 until:2020-06-30', ['茶经'], ['旅行'])
    await page.evaluate(setQuery('武夷山 since:2026-01-01'))
    await expectRows('武夷山 since:2026-01-01', ['旅行'], ['茶经'])
    await page.keyboard.press('Escape')

    // 门 3：-排除 与 "短语"（后端 FTS NOT / FTS5 短语）
    await page.keyboard.press('Control+k')
    await until(page, `!!document.querySelector('${PAL} input')`, 15000, 300)
    await page.evaluate(setQuery('武夷山 -旅行'))
    await expectRows('武夷山 -旅行', ['茶经', '乌龙'], ['旅行'])
    await page.evaluate(setQuery('"岩茶是乌龙茶"'))
    await expectRows('"岩茶是乌龙茶"', ['茶经'], ['乌龙', '旅行'])
    await page.keyboard.press('Escape')

    // 门 4：打开命中笔记定位到命中词（queueSearchGoto + nova:goto-term）
    await page.keyboard.press('Control+k')
    await until(page, `!!document.querySelector('${PAL} input')`, 15000, 300)
    await page.evaluate(setQuery('岩茶'))
    await until(page, `[...document.querySelectorAll('${PAL} [role="option"]')].some(o => o.textContent.includes('茶经'))`, 15000, 300)
    await page.keyboard.press('Enter')
    await until(page, `!document.querySelector('${PAL}') && document.querySelector('.ProseMirror')?.textContent.includes('乌龙茶的代表')`, 15000, 300)
    const sel = await until<string>(page, `window.getSelection()?.toString() || ''`, 15000, 300)
    expect(sel, '打开后首处命中词被选中定位').toBe('岩茶')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
