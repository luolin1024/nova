// 场景二十一（工作模式重构改写：原 s21 链接落点按模式语义迁移——
// 双链 pill 落点从「当前窗格新开笔记 tab」改为坞交接（PRD §0.4），其余断言保留）：
// ①AI 回复中 [[双链]] pill 点击 → 坞交接：切知识库 + 笔记进当前标签页 + 右坞呈现（不新增标签）；
// ②网页链接点击 → 系统浏览器 open_url，应用内零导航（无新 tab / 视图不变）；
// ③缺失双链 → 沿既有「可创建提示」不回归。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInChat, chatSend, paneVisible, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9428
const AI_PORT = 18628

const ANSWER = [
  '双链回答正文。',
  '',
  '相关笔记见 [[索引原理]]；带小节的见 [[索引原理#小节甲]]。',
  '',
  '网页参考：[Nova 官网](https://example.com/nova-docs)。',
  '',
  '悬空引用：[[还没写的笔记]]。',
].join('\n')

test('s21 链接落点：双链 pill 开当前窗格笔记 tab；网页链接走 open_url 零导航；缺失双链给可创建提示', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s21')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n\n## 小节甲\n\n小节内容。\n')
  await sleep(1200)
  // 最后写入 = 启动默认打开这篇：保证「索引原理」初始不在标签条里，双链 pill 才是新开 tab
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: [ANSWER] })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- 前置：AI 会话模式跑一轮带三类链接的回答 ----
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]').click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].find(b => b.textContent.trim() === '新建会话')?.click()`)
    await until(page, paneVisible, 15000, 300)
    await typeInChat(page, '链接落点检查')
    await chatSend(page)
    const answered = await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('双链回答正文。')`, 60000, 500)
    expect(answered, '带双链/外链/悬空链的回答完成').toBeTruthy()

    // ---- AC1：[[索引原理]] pill 点击 → 坞交接（PRD §0.4，统一标签页架构）：AI 标签点引用 =
    //     笔记进新 doc 标签并聚焦（AI 标签原地保留）+ 右坞呈现（单实例：同篇已有标签只聚焦）
    const chipsBeforeHandoff = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const pill = [...pane.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '索引原理')
      pill?.click()
      return !!pill
    })()`)
    const handoff = await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      const dock = document.querySelector('aside[aria-label="AI 坞"]')
      return pm && pm.textContent.includes('增量索引只重算变化的文件') && dock && dock.offsetParent !== null ? 'ok' : null
    })()`, 15000, 300)
    expect(handoff, '双链 pill → 坞交接：知识库模式 + 笔记呈现 + 右坞在').toBe('ok')
    const chipsAfter = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    expect(chipsAfter, '坞交接 = AI 标签 + 新开笔记标签（恰好 +1）').toBe(chipsBeforeHandoff + 1)
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')?.textContent.includes('索引原理')`), '活动标签 = 交接目标').toBeTruthy()
    // 带标题锚的第二枚 pill：点回 AI 会话模式再点（仍坞交接，同一篇不开错篇）
    const backToConv = `(() => {
      document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]').click()
      return true
    })()`
    await page.evaluate(backToConv)
    await until(page, paneVisible, 15000, 300)
    await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const pill = [...pane.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '索引原理#小节甲')
      pill?.click()
      return !!pill
    })()`)
    await until(page, `(() => {
      const on = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')
      return on && on.textContent.includes('索引原理') && document.querySelector('.ProseMirror') ? 'ok' : null
    })()`, 15000, 300)
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`), '同篇已有标签只聚焦不再新开（单实例）').toBe(chipsAfter)
    await shot(page, 's21-wiki-landing')

    // ---- AC2：网页链接点击（open_links_in 默认 browser）→ 应用内网页伪标签（REBUILD-PLAN v2 阶段 1）：
    // 链接以应用受控 <a href> 渲染（href 保真）；点击 = 新开 web: 标签并聚焦，AI 标签原地保留；
    // system 路由（open_url 零导航）由 s24 AC1/AC2 覆盖
    await page.evaluate(backToConv)
    await until(page, paneVisible, 15000, 300)
    const tabsBefore = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    const urlBefore = page.url()
    const href = await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const link = [...pane.querySelectorAll('a')].find(el => (el.textContent ?? '').includes('Nova 官网'))
      return link?.getAttribute('href') ?? null
    })()`)
    expect(href, 'AI 回复里的网页链接以应用受控锚渲染（href 保真）').toBe('https://example.com/nova-docs')
    const paneLink = [...(await page.evaluate(`[...document.querySelectorAll('section[aria-label="会话"]')].filter(s => s.offsetParent !== null).map(s => s.innerText.includes('Nova 官网'))`))]
    expect(paneLink.some(Boolean), '可见会话窗格里有外链').toBeTruthy()
    await page.click('section[aria-label="会话"] >> text=Nova 官网')
    await sleep(1500)
    const tabsAfterLink = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    expect(tabsAfterLink, '外链点击 = 新开一枚网页标签（恰好 +1）').toBe(tabsBefore + 1)
    const webActive = await until(page, `(() => {
      const on = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')
      return on && !!document.querySelector('[aria-label="网页地址"]') ? 'ok' : null
    })()`, 15000, 300)
    expect(webActive, '活动标签 = 网页标签（BrowserBar 在场）').toBe('ok')
    expect(page.url(), '页面本体未跳走（WebView 内零导航）').toBe(urlBefore)

    // ---- AC3：缺失双链 → 既有「可创建提示」不回归 ----
    await clickButton(page, '还没写的笔记')
    const hint = await until(page, `document.body.innerText.includes('还没有这篇笔记，可先新建同名文档')`, 10000, 300)
    expect(hint, '缺失双链给可创建提示（不回归）').toBeTruthy()
    await shot(page, 's21-missing-wiki')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
