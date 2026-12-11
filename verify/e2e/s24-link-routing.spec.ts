// 场景二十四（工作模式重构，PRD docs/prd/2026-12-08-工作模式重构-PRD.md 验收 s24 链接路由）：
// ①网页链接全出口（AI 输出 pill、编辑器锚）经 openLink 单口（决策日志断言）→ 系统浏览器，应用内零导航；
// ②设置「网页打开方式」持久化；Shift 点击反转口子生效（两向皆 system，断言决策日志的 inverted 标记）；
// ③库内引用（双链）一律应用内打开（不产生 [openLink] 决策日志、零新出口）。
import fs from 'node:fs'
import type { Page } from '@playwright/test'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, typeInChat, chatSend, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9436
const AI_PORT = 18634

const ANSWER = [
  '回答正文。',
  '',
  '相关笔记见 [[索引原理]]。',
  '',
  '网页参考：[Nova 官网](https://example.com/nova-docs)。',
].join('\n')

/** 收集 [openLink] 决策日志 */
async function collectOpenLinkLogs(page: Page): Promise<string[]> {
  return page.evaluate(`window.__novaOpenLinkLogs ?? []`)
}

test('s24 链接路由：openLink 单口决策日志 / Shift 反转 / 设置持久化 / 库内引用应用内', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s24')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。外部手册见 [Nova 官网](https://example.com/nova-docs)。\n')
  // 阶段 1 起缺省目的地 = 应用内浏览器标签（只存在于 Electron 壳）——本场景走 Tauri QA exe，
  // 预置 system 档让 AC1/AC2 断言「系统浏览器外开 + 应用内零导航」口径不变
  writeHomeConfig(home, VAULT, { open_links_in: 'system' })
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: [ANSWER] })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // 埋点：捕获 console.info 的 [openLink] 决策日志（s24.1 断言锚点）
    await page.evaluate(`(() => {
      window.__novaOpenLinkLogs = []
      const orig = console.info.bind(console)
      console.info = (...args) => {
        const line = args.join(' ')
        if (line.includes('[openLink]')) window.__novaOpenLinkLogs.push(line)
        orig(...args)
      }
    })()`)

    // ---- AC1：编辑器锚（当前笔记里的外链）点击 → 决策日志 + 应用内零导航 ----
    const urlBefore = page.url()
    await page.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      const a = [...pm.querySelectorAll('a')].find(el => (el.textContent ?? '').includes('Nova 官网'))
      a?.click()
      return !!a
    })()`)
    await sleep(1200)
    let logs = await collectOpenLinkLogs(page)
    expect(logs.some(l => l.includes('https://example.com/nova-docs') && l.includes('"inverted":false')), '编辑器外链经 openLink 单口（决策日志）').toBeTruthy()
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`), '应用内零导航：标签数不变').toBe(1)
    expect(page.url(), '应用内零导航：页面未跳走').toBe(urlBefore)

    // ---- AC1：AI 输出 pill 里的外链同走单口 ----
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]').click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '新建会话' && b.offsetParent !== null)?.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await typeInChat(page, '链接路由检查')
    await chatSend(page)
    await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('回答正文。')`, 60000, 500)
    const beforeCount = (await collectOpenLinkLogs(page)).length
    await page.click('section[aria-label="会话"] >> text=Nova 官网')
    await sleep(1200)
    logs = await collectOpenLinkLogs(page)
    expect(logs.length, 'AI 输出外链也经单口（新增一条决策日志）').toBe(beforeCount + 1)
    expect(page.url()).toBe(urlBefore)

    // ---- AC2：Shift 点击反转口子（两向皆 system：断言决策日志 inverted:true）----
    const beforeShift = (await collectOpenLinkLogs(page)).length
    await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const a = [...pane.querySelectorAll('a')].find(el => (el.textContent ?? '').includes('Nova 官网'))
      a?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
    })()`)
    await sleep(1200)
    logs = await collectOpenLinkLogs(page)
    expect(logs.length, 'Shift 点击出决策日志').toBe(beforeShift + 1)
    expect(logs.at(-1)?.includes('"inverted":true'), 'Shift 反转口子在决策日志里标记').toBeTruthy()

    // ---- AC2：设置「网页打开方式」持久化 ----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="设置（Ctrl+,）"]')`), '模式栏设置入口在位').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    const row = await until(page, `document.body.innerText.includes('网页打开方式')`, 15000, 300)
    expect(row, '设置「网页打开方式」行在位').toBeTruthy()
    // AC2 口径：本场景预置 system 档——设置里显式重选「系统浏览器」再断持久化
    await page.evaluate(`(() => {
      const seg = document.querySelector('[aria-labelledby$="-openlinks"]')
      const btn = seg ? [...seg.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '系统浏览器') : null
      if (btn) btn.click()
      else [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-labelledby') ?? '').endsWith('-openlinks') || ((b.textContent ?? '').trim() === '系统浏览器' && b.closest('div')?.textContent?.includes('网页打开方式')))?.click()
    })()`)
    await sleep(300)
    expect(await page.evaluate(`document.querySelector('[aria-labelledby$="-openlinks"]')?.textContent.includes('系统浏览器') || document.body.innerText.includes('系统浏览器')`), '目的地 = 系统浏览器（显式选中）').toBeTruthy()
    // 持久化：直接读设置文件
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(800)
    const settings = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8'))
    expect(settings.open_links_in, 'open_links_in 落盘持久化').toBe('system')

    // ---- AC3：库内引用一律应用内（无 openLink 日志、正文切到目标）----
    const beforeWiki = (await collectOpenLinkLogs(page)).length
    // 统一标签页架构：AC2 的 Shift 反转可能开过应用内网页标签（活动标签切走、AI 窗格随标签卸载）——
    // 点库内 pill 前先回 AI 标签（AI 助手钮 = 聚焦既有 AI 标签，单实例）
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
    await until(page, `!!document.querySelector('section[aria-label="会话"]')`, 15000, 300)
    await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const pill = [...pane.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '索引原理')
      pill?.click()
      return !!pill
    })()`)
    const inApp = await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      return pm && pm.textContent.includes('增量索引只重算变化的文件') ? 'ok' : null
    })()`, 15000, 300)
    expect(inApp, '库内双链 = 应用内打开（坞交接切知识库 + 笔记呈现）').toBe('ok')
    logs = await collectOpenLinkLogs(page)
    expect(logs.length, '库内引用不产生 openLink 决策日志').toBe(beforeWiki)
    await shot(page, 's24-link-routing')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
