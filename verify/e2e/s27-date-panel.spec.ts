// 场景二十七（工作模式重构修订七，右槽日期组件，0ab 待办①）：
// ①右槽头部「日期」钮在位，点击切激活组件=日期；②月历渲染：当前月、周一始、今日描边（无「今天/昨天」文字——负责人裁定）；
// ③有日志笔记的日期高亮（staging 预置两份 journal/YYYY-MM-DD.md）；④点已有日期=打开该日（不新建）；
// 点空日期=按该日新建并打开（fs 断言落盘 `# <日期>`）；⑤‹›切月：上月无高亮，切回本月高亮恢复。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9444

const pad = (n: number) => String(n).padStart(2, '0')
const now = new Date()
const Y = now.getFullYear()
const M = now.getMonth() + 1
const TODAY = `${Y}-${pad(M)}-${pad(now.getDate())}`
// 同月再取一个不与今日重合的日期做第二份 fixture
const otherDay = now.getDate() === 1 ? 2 : 1
const OTHER = `${Y}-${pad(M)}-${pad(otherDay)}`
// 一个本月确定不存在日志的日子（≥28 保证任何月份都合法）
const emptyDay = [20, 21, 22, 23, 24, 25, 26, 27, 28].find(d => d !== now.getDate() && d !== otherDay)!
const EMPTY = `${Y}-${pad(M)}-${pad(emptyDay)}`

const CAL = `document.querySelector('[aria-label="日志日历"]')`
const dayBtn = (date: string) => `${CAL}.querySelector('button[aria-label="${date}"]')`

test('s27 右槽日期组件：月历渲染 + 日志日高亮 + 点日期打开/创建该日日志 + 切月', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, dir } = stage('s27')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
  // 日期组件 fixture：本月两份日志（今日 + 另一日）
  fs.mkdirSync(`${VAULT}/journal`, { recursive: true })
  fs.writeFileSync(`${VAULT}/journal/${TODAY}.md`, `# ${TODAY}\n\n今日内容。\n`)
  fs.writeFileSync(`${VAULT}/journal/${OTHER}.md`, `# ${OTHER}\n\n另一日内容。\n`)
  writeHomeConfig(home, VAULT)
  await sleep(1200)

  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ①头部「日期」钮在位，点击切激活组件=日期 ----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="右槽头部"] button[aria-label="日期"]')`), '右槽头部日期钮在位（六钮）').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="右槽头部"] button[aria-label="日期"]').click()`)
    expect(await until(page, `!!${CAL}`, 15000, 300), '点击后日历渲染').toBeTruthy()

    // ---- ②月历渲染：当前月 + 周一始 + 今日描边 + 无「今天/昨天」文字 ----
    expect(await page.evaluate(`${CAL}.querySelector('[aria-label="日历月份"]').textContent.includes(${JSON.stringify(`${Y} 年 ${M} 月`)})`), '显示当前月').toBeTruthy()
    expect(await page.evaluate(`${CAL}.querySelector('.grid span').textContent`), '周头从周一开始').toBe('一')
    expect(await page.evaluate(`!!${dayBtn(TODAY)} && !!${dayBtn(TODAY)}.getAttribute('data-today')`), '今日有描边标记').toBeTruthy()
    expect(await page.evaluate(`!${CAL}.textContent.includes('今天') && !${CAL}.textContent.includes('昨天')`), '无「今天/昨天」相对文字（负责人裁定）').toBeTruthy()

    // ---- ③日志日高亮：两份 fixture 都标出 ----
    expect(await until(page, `!!${dayBtn(TODAY)}.getAttribute('data-journal')`, 15000, 300), '今日日志高亮').toBeTruthy()
    expect(await until(page, `!!${dayBtn(OTHER)}.getAttribute('data-journal')`, 15000, 300), '另一日志日高亮').toBeTruthy()
    expect(await page.evaluate(`${CAL}.querySelectorAll('[data-journal]').length`), '本月高亮恰两日').toBe(2)
    await shot(page, 's27-calendar-default')

    // ---- ④a 点空日期：按该日新建并打开（fs 断言落盘）----
    await page.evaluate(`${dayBtn(EMPTY)}.click()`)
    expect(await until(page, `document.body.innerText.includes(${JSON.stringify(EMPTY)})`, 15000, 300), '空日期新建并打开').toBeTruthy()
    await sleep(800) // 等 save 落盘
    expect(fs.existsSync(`${VAULT}/journal/${EMPTY}.md`), '该日日志文件落盘').toBeTruthy()
    expect(fs.readFileSync(`${VAULT}/journal/${EMPTY}.md`, 'utf8'), '新建正文 = # 日期').toBe(`# ${EMPTY}\n\n`)

    // ---- ④b 点已有日期：打开该日，不再新建 ----
    const before = fs.readdirSync(`${VAULT}/journal`).length
    await page.evaluate(`document.querySelector('[aria-label="右槽头部"] button[aria-label="日期"]').click()`)
    await page.evaluate(`${dayBtn(OTHER)}.click()`)
    expect(await until(page, `document.querySelector('.ProseMirror') && document.body.innerText.includes(${JSON.stringify('另一日内容')})`, 15000, 300), '已有日期打开该日内容').toBeTruthy()
    expect(fs.readdirSync(`${VAULT}/journal`).length, '打开已有日期不新建文件').toBe(before)
    await shot(page, 's27-journal-opened')

    // ---- ⑤切月：上月无高亮，切回本月恢复 ----
    await page.evaluate(`document.querySelector('[aria-label="右槽头部"] button[aria-label="日期"]').click()`)
    await page.evaluate(`${CAL}.querySelector('button[aria-label="上一月"]').click()`)
    const prev = M === 1 ? `${Y - 1} 年 12 月` : `${Y} 年 ${M - 1} 月`
    expect(await until(page, `${CAL}.querySelector('[aria-label="日历月份"]').textContent.includes(${JSON.stringify(prev)})`, 15000, 300), '‹ 切到上月').toBeTruthy()
    expect(await page.evaluate(`${CAL}.querySelectorAll('[data-journal]').length`), '上月无日志高亮').toBe(0)
    await page.evaluate(`${CAL}.querySelector('button[aria-label="下一月"]').click()`)
    expect(await until(page, `!!${dayBtn(OTHER)}.getAttribute('data-journal')`, 15000, 300), '› 切回本月高亮恢复').toBeTruthy()
    await shot(page, 's27-month-switch-back')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
