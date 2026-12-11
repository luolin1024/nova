// 场景 ui5（T-31 + T-82 双门禁，2026-12-12）：
// 1) 窗口缩放管线：真点击 最大化/还原（plugin:window|toggle_maximize 桥）——原生窗口 resize
//    （与拖边缩放同一 OS resize 事件流；指针手势本身是 OS 输入，任何 DOM 测试面都无法合成）
//    → 视口跟随重排（tauri://resize 广播链）+ WindowChrome onResized 同步（最大化↔还原键翻转）。
// 2) T-82 树竞态消除：启动即默认打开 pages/深处/竞态笔记.md → mount tick × 自动展开竞态后
//    展开链三行齐（pages、深处、笔记行）；Ctrl+S 存盘触发 tick → 短窗内稳定回到完整展开链
//    （回归锁：mount 整表替换抹层、tick 按拉取失败误判死键两类塌陷都不得复现 >15s 卡 0 子行）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

/** 展开链完整性（T-82 门禁口径）：三行齐 + 两祖先目录行处展开态（data-open="1"）→ 'ok'，否则 'bad' */
const treeOk = (note: string) =>
  `(() => {
    const rows = [...document.querySelectorAll('[data-row]')].map(r => String(r.dataset.path ?? '').replaceAll('\\\\', '/'))
    const open = document.querySelectorAll('[data-row][data-open="1"]').length
    const ok = rows.some(p => p.endsWith('${note}')) && rows.some(p => p.endsWith('pages')) && rows.some(p => p.endsWith('pages/深处')) && open === 2
    return ok ? 'ok' : 'bad'
  })()`

test('ui5.1 窗口缩放管线：最大化/还原真点击 → 视口跟随重排 + chrome 键同步', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stage('ui5-a')
  const VAULT = `${home}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n窗口缩放回归基线。\n')
  writeHomeConfig(home, VAULT)
  await sleep(300)
  const app = await launchApp(9451, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    const before = await page.evaluate(`({ w: window.innerWidth, h: window.innerHeight })`)

    // ---- 最大化：原生 resize（工作区尺寸）→ 视口跟随 + 还原键出现（onResized→isMaximized 同步） ----
    await page.locator('button[aria-label="最大化"]').click()
    const avail = await page.evaluate(`({ w: screen.availWidth, h: screen.availHeight })`)
    await expect.poll(() => page.evaluate(`window.innerWidth`), { timeout: 15000 }).toBeGreaterThanOrEqual(avail.w - 60)
    await expect.poll(() => page.evaluate(`window.innerHeight`), { timeout: 15000 }).toBeGreaterThanOrEqual(avail.h - 60)
    expect(await page.evaluate(`window.innerWidth`), '最大化确实改变了窗口尺寸').toBeGreaterThan(before.w + 200)
    const restore = page.locator('button[aria-label="还原"]')
    await expect(restore).toBeVisible()
    const hit = await restore.evaluate(el => {
      const r = el.getBoundingClientRect()
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!at && (at === el || el.contains(at))
    })
    expect(hit, '最大化后还原键可点（resize 后 chrome 命中面完好）').toBeTruthy()
    await shot(page, 'ui5-maximized')

    // ---- 还原：回到原尺寸 + 键翻回最大化 ----
    await restore.click()
    await expect.poll(() => page.evaluate(`Math.abs(window.innerWidth - ${before.w})`), { timeout: 15000 }).toBeLessThanOrEqual(60)
    await expect(page.locator('button[aria-label="最大化"]')).toBeVisible()
    await shot(page, 'ui5-restored')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('ui5.2 T-82 树竞态消除：子目录笔记启动即开，mount 后展开链完整、存盘 tick 后稳定不塌', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stage('ui5-b')
  const VAULT = `${home}/vault`
  // 库里唯一一篇 = 子目录笔记 → 启动默认打开它 → mount tick × 自动展开竞态必然发生
  fs.mkdirSync(`${VAULT}/pages/深处`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/深处/竞态笔记.md`, '# 竞态笔记\n\nmount 后祖先展开链必须有子行（T-82 回归锁）。\n')
  writeHomeConfig(home, VAULT)
  await sleep(300)
  const app = await launchApp(9452, home, userdata)
  const page = app.page
  const NOTE = 'pages/深处/竞态笔记.md'
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- 门禁 1：mount 收敛后展开链三行齐——修复前 tick 整表替换会把在途层抹成 0 子行 ----
    await expect.poll(() => page.evaluate(treeOk(NOTE)), { timeout: 20000, interval: 300 }).toBe('ok')
    await shot(page, 'ui5-tree-mounted')

    // ---- 门禁 2：存盘触发 tick → 稳定回到完整展开链（瞬态塌陷须自愈，>15s 卡 0 子行不得复现） ----
    await page.evaluate(`(() => { const ed = document.querySelector('.ProseMirror'); ed.focus(); document.execCommand('insertText', false, ' 存盘触发 tick。') })()`)
    await sleep(300)
    await page.keyboard.press('Control+s')
    await expect.poll(() => page.evaluate(treeOk(NOTE)), { timeout: 15000, interval: 500 }).toBe('ok')
    await shot(page, 'ui5-tree-after-tick')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
