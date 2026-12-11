// 场景 26（崩溃捕获，HANDOFF 0ad MemCrashDiag 缺口清单落地验证）：
// ①本地层零门槛：CDP 注入未处理拒绝 → fs 断言 crash 日志出现 js_error 行（本地明细只落本地，无同意门槛）；
//   业务日志同步留 ERROR 痕（tracing）；②设置「崩溃报告」开关：默认关、未开遥测时开启项禁用（同意门联动）、
//   开启遥测后可开、落盘持久化、重开对话框仍在。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9441

const crashLog = (home: string): string => {
  try {
    const dir = `${home}/logs`
    return fs
      .readdirSync(dir)
      .filter(f => f.startsWith('nova-crash'))
      .map(f => fs.readFileSync(`${dir}/${f}`, 'utf8'))
      .join('\n')
  } catch {
    return ''
  }
}

const bizLog = (home: string): string => {
  try {
    const dir = `${home}/logs`
    return fs
      .readdirSync(dir)
      .filter(f => f.startsWith('nova.'))
      .map(f => fs.readFileSync(`${dir}/${f}`, 'utf8'))
      .join('\n')
  } catch {
    return ''
  }
}

test('s26 崩溃捕获：js_error 落盘 + 业务日志留痕；崩溃报告开关默认关/同意门联动/持久化', async ({}, testInfo) => {
  const { home, userdata, dir } = stage('s26-crash')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/崩溃捕获.md`, '# 崩溃捕获\n\n未处理拒绝应当被前端全局钩子落进本地 crash 日志。\n')
  writeHomeConfig(home, VAULT)

  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- AC1 本地层：未处理拒绝 → crash 日志出现 js_error 行（默认无同意也落本地）----
    // setTimeout 包裹：不被 playwright 的 evaluate 等待吞掉，页面侧真实触发 unhandledrejection
    await page.evaluate(`setTimeout(() => { void Promise.reject(new Error('s26 未处理拒绝探针')) }, 0)`)
    let line = ''
    for (let t = 0; t < 20000 && !line; t += 400) {
      line = crashLog(home).split('\n').find(l => l.includes('\tjs_error\trejection\t') && l.includes('s26 未处理拒绝探针')) ?? ''
      if (!line) await sleep(400)
    }
    expect(line, 'crash 日志出现 js_error 行（格式 = UTC时间\\tkind\\tcode\\t明细，一条 crash 一行）').toBeTruthy()
    expect(line.split('\\n').every(l => l.length > 0), '行内换行已转义，明细不断行').toBeTruthy()
    // tracing 明细含多行堆栈（kind= 字段落在尾行）：整文匹配，不逐行
    let bizHit = false
    for (let t = 0; t < 20000 && !bizHit; t += 400) {
      const t2 = bizLog(home)
      bizHit = t2.includes('ERROR') && t2.includes('kind="js_error"') && t2.includes('s26 未处理拒绝探针')
      if (!bizHit) await sleep(400)
    }
    expect(bizHit, '业务日志同步留 ERROR 痕（tracing 通道）').toBeTruthy()

    // ---- AC2 设置「崩溃报告」：默认关；遥测未同意时开启项禁用（同意门联动）----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '隐私')?.click()`)
    const crashRow = await until(page, `document.body.innerText.includes('崩溃报告')`, 15000, 300)
    expect(crashRow, '设置「崩溃报告」行在位').toBeTruthy()
    const radioState = await until(
      page,
      `(() => {
        const g = document.querySelector('[aria-labelledby$="-crash"]')
        if (!g) return null
        const radios = [...g.querySelectorAll('[role="radio"]')]
        return JSON.stringify({ checked: radios.map(r => r.getAttribute('aria-checked')), disabled: radios.map(r => r.disabled) })
      })()`,
      15000,
      300,
    )
    const radios = JSON.parse(String(radioState)) as { checked: (string | null)[]; disabled: boolean[] }
    expect(radios.checked, '默认值 = 关闭').toEqual(['true', 'false'])
    expect(radios.disabled[1], '遥测未同意 → 「开启」禁用（同意门联动）').toBe(true)

    // ---- AC3 开启遥测后可开崩溃报告；再关遥测立即禁用；重开遥测恢复 ----
    await page.evaluate(`[...document.querySelectorAll('[aria-labelledby$="-telemetry"] [role="radio"]')].find(b => (b.textContent ?? '').trim() === '开启')?.click()`)
    const enabled = await until(page, `(() => { const r = [...document.querySelectorAll('[aria-labelledby$="-crash"] [role="radio"]')][1]; return r && !r.disabled ? 'ok' : null })()`, 15000, 300)
    expect(enabled, '遥测开启 → 「开启」解禁').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-labelledby$="-crash"] [role="radio"]')].find(b => (b.textContent ?? '').trim() === '开启')?.click()`)
    const onChecked = await until(page, `(() => { const r = [...document.querySelectorAll('[aria-labelledby$="-crash"] [role="radio"]')][1]; return r?.getAttribute('aria-checked') === 'true' ? 'ok' : null })()`, 15000, 300)
    expect(onChecked, '崩溃报告切到开启').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-labelledby$="-telemetry"] [role="radio"]')].find(b => (b.textContent ?? '').trim() === '关闭')?.click()`)
    const lockedAgain = await until(page, `(() => { const r = [...document.querySelectorAll('[aria-labelledby$="-crash"] [role="radio"]')][1]; return r?.disabled ? 'ok' : null })()`, 15000, 300)
    expect(lockedAgain, '遥测关闭 → 「开启」立即再禁用（双门 fail-closed 的 UI 面）').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-labelledby$="-telemetry"] [role="radio"]')].find(b => (b.textContent ?? '').trim() === '开启')?.click()`)
    await sleep(300)

    // ---- AC4 持久化：保存 → settings.json 落 crash_report=true；重开对话框仍为开启 ----
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    let persisted = false
    for (let t = 0; t < 15000 && !persisted; t += 500) {
      try { persisted = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')).crash_report === true } catch {}
      if (!persisted) await sleep(500)
    }
    expect(persisted, 'crash_report 落盘持久化').toBeTruthy()
    // 等保存链路走完、对话框真正关掉，再重开（保存 = setSettings + AI/研究配置多段 IPC）
    for (let t = 0; t < 15000; t += 300) {
      const gone = await page.evaluate(`!document.querySelector('[aria-label="设置分组"]')`)
      if (gone) break
      await sleep(300)
    }
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '隐私')?.click()`)
    const rowAgain = await until(page, `document.body.innerText.includes('崩溃报告')`, 15000, 300)
    expect(rowAgain, '重开对话框：隐私组在位').toBeTruthy()
    const stillOn = await until(page, `(() => { const r = [...document.querySelectorAll('[aria-labelledby$="-crash"] [role="radio"]')][1]; return r?.getAttribute('aria-checked') === 'true' ? 'ok' : null })()`, 15000, 300)
    expect(stillOn, '重开对话框：崩溃报告仍为开启').toBe('ok')
    await shot(page, 's26-crash')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
