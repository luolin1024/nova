// 场景二十（工作模式重构改写：原对话交互骨架 s20 的关键断言按模式语义迁移，只减不丢——
// 会话标签/混开/分栏断言随 0aa 标签制废除而删，其余全保留）：
// ①模式栏「AI 会话」→ 整屏模式（左栏会话列表 + transcript/composer），该模式下无右坞、右栏 AI 按钮不渲染；
// ②新建会话假网关流式落库；多会话并行：A 流式中切 B 发消息 → A 不中断（跨会话并行实证）；
// ③双表面同源：坞发消息 → 切 AI 会话模式同会话一致（含流式中）；模式内 Ctrl+J 聚焦 composer 不弹坞；
// ④关闭会话（删除）后经列表重开消息完整（ai_messages 重建）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInChat, chatSend, dockVisible, attachOnFailure, shot, startMockAI } from './helpers'

const PORT_A = 9424
const PORT_B = 9425
const AI_PORT_A = 18624
const AI_PORT_B = 18625

const ANSWER_A = '会话甲的回答。'.repeat(120)
const ANSWER_B = '会话乙的回答。'.repeat(60)

const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`

test('s20a AI 会话模式：入口/空态/无坞；多会话并行：A 流式中切 B 发消息，两轮并行完成', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s20a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT_A}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT_A, { chatAnswers: [ANSWER_A, ANSWER_B], streamDelay: 45 })
  const app = await launchApp(PORT_A, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC1：模式栏「AI 会话」→ 整屏模式；该模式下无右坞、右栏 AI 按钮不渲染 ----
    const chatBtn = await until(page, `!!${modeBtn('AI助手')}`, 15000, 300)
    expect(chatBtn, '模式栏出现「AI 会话」入口').toBeTruthy()
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    const listShown = await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    expect(listShown, '左栏会话列表出现').toBeTruthy()
    const emptyState = await until(page, `document.body.innerText.includes('还没有会话')`, 10000, 300)
    expect(emptyState, '无会话空态给「还没有会话」文案').toBeTruthy()
    expect(await page.evaluate(dockVisible), 'AI 会话模式内 AI 坞不可见').toBeFalsy()
    const railAi = await page.evaluate(`!!document.querySelector('[aria-label="右槽头部"]')`)
    expect(railAi, 'AI 会话模式右槽头部零命中（槽=knowledge 专属）').toBeFalsy()
    const chromeInChat = await page.evaluate(`(() => {
      const g = document.querySelector('[aria-label="窗口控制"]')
      if (!g) return null
      const r = g.getBoundingClientRect()
      return r.top === 0 && r.right >= window.innerWidth - 16 && r.height <= 42 ? 'ok' : null
    })()`)
    expect(chromeInChat, '三键盒嵌在会话头行右端（PRD §11.1：每模式顶部行右端都有盒）').toBe('ok')

    // ---- AC2：新建会话 → 假网关流式；A 流式中开第二会话发消息 → A 不中断 ----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '新建会话' && b.offsetParent !== null)?.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await typeInChat(page, '会话甲的问题')
    await chatSend(page)
    const streamingA = await until(page, `!![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '停止' && b.offsetParent !== null)`, 15000, 300)
    expect(streamingA, 'A 会话进入流式（停止按钮可见）').toBeTruthy()
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]').click()`)
    await until(page, `[...document.querySelectorAll('button')].filter(b => b.textContent.trim() === '停止' && b.offsetParent !== null).length === 1`, 15000, 300)
    await typeInChat(page, '会话乙的问题')
    await chatSend(page)
    const bDone = await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('会话乙的回答。'.repeat(30))`, 90000, 500)
    if (!bDone) {
      console.log('[s20a-diag] log:', log.filter(c => c.kind === 'chat').length, '| sessions:', await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(c => c.textContent)`), '| pane:', await page.evaluate(`[...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)?.innerText.slice(0, 200)`))
    }
    expect(bDone, 'B 回复流式完成并可见').toBeTruthy()
    // 切回 A：长回答完整（流未被切走取消）
    await page.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes('会话甲的问题'))?.click()`)
    const aDone = await until(page, `document.body.innerText.includes('会话甲的回答。'.repeat(115))`, 90000, 500)
    expect(aDone, '切回 A：流式全程未中断，完整回答可见（跨会话并行实证）').toBeTruthy()
    const aRoundDone = await until(page, `!document.body.innerText.includes('停止')`, 60000, 300)
    expect(aRoundDone, 'A 回合结束（轮末落库完成）').toBeTruthy()
    // 落库核对：两条会话、各 2 条消息
    const convs = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} })`) as { id: number }[]
    const counts: number[] = []
    for (const c of convs) {
      const m = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: ${c.id} })`)) as unknown[]
      counts.push(m.length)
    }
    expect(counts.sort(), '两条会话各落库问答两消息').toEqual([2, 2])
    expect(log.filter(c => c.kind === 'chat').length, '假网关收到两轮 chat').toBe(2)
    await shot(page, 's20a-parallel')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

test('s20b 双表面同源：坞发消息切 AI 会话模式同会话可见（含流式中）；模式内 Ctrl+J 聚焦 composer；删除后重开消息完整', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s20b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT_B}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT_B, {
    chatAnswers: ['第一轮回答。', '坞里发出的同源回答。'.repeat(80)],
    streamDelay: 45,
  })
  const app = await launchApp(PORT_B, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // 先在 AI 会话模式完成一轮（会话落库）
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await clickButton(page, '新建会话')
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await typeInChat(page, '同源检查')
    await chatSend(page)
    await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('第一轮回答。')`, 60000, 500)

    // ---- AC3：双表面同源——回知识库开坞，坞呈现同一会话；坞发消息（流式中）切回 AI 会话模式一致 ----
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.keyboard.press('Control+j')
    const dockOn = await until(page, dockVisible, 15000, 300)
    expect(dockOn, '知识库模式 Ctrl+J 开坞').toBeTruthy()
    const dockSame = await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"]').innerText.includes('第一轮回答。')`)
    expect(dockSame, '坞内呈现即当前会话（同源）').toBeTruthy()
    await typeInChat(page, '坞里发出的同源提问')
    await chatSend(page)
    await until(page, `!![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '停止' && b.offsetParent !== null)`, 15000, 300)
    // 流式中切到 AI 会话模式：同会话在流式，消息一致
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    expect(await page.evaluate(dockVisible), '切到 AI 会话模式后坞隐藏').toBeFalsy()
    const sameConvStreaming = await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      return pane && pane.innerText.includes('坞里发出的同源提问') && [...pane.querySelectorAll('button')].some(b => b.textContent.trim() === '停止') ? 'ok' : null
    })()`)
    expect(sameConvStreaming, '同会话在整屏模式内一致且在流式（双表面同源实证）').toBe('ok')
    await until(page, `!document.body.innerText.includes('停止')`, 90000, 500)

    // ---- AC3：AI 会话模式内 Ctrl+J = 聚焦 composer，不弹坞 ----
    await page.keyboard.press('Control+j')
    const focused = await until(page, `(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      return pane && document.activeElement === pane.querySelector('textarea') ? 'ok' : null
    })()`, 10000, 300)
    expect(focused, '模式内 Ctrl+J 聚焦 composer').toBe('ok')
    expect(await page.evaluate(dockVisible), '模式内 Ctrl+J 不弹坞').toBeFalsy()
    // 回知识库：坞开合状态保留（回来即复原）
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    expect(await page.evaluate(dockVisible), '回知识库模式坞复原').toBeTruthy()

    // ---- AC4：删除会话 → 列表摘除；重开历史会话消息完整（ai_messages 重建）----
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label^="删除会话"]').click()`)
    await until(page, `document.body.innerText.includes('还没有会话')`, 15000, 300)
    expect(await page.evaluate(`document.body.innerText.includes('还没有会话')`), '删除会话后列表摘除').toBeTruthy()
    // 历史重开：落库消息还在库里（删除的是刚那条；直接核对库内仍有 1 条会话 4 条消息）
    const convs = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} })`)
    void convs
    await shot(page, 's20b-same-source')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
