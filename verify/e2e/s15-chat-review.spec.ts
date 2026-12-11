// 场景十五（ChatReview M1 对话改造，PRD docs/prd/2026-12-07-ChatReview-PRD.md 验收 s15 + 裁定补充节）：
// 三个用例——①推理默认折叠、steps 随轮末落库、重启后历史消息仍可展开；②三命令全语义
// （/fork 含同名技能冲突、/compact 装配变化、/btw 收进与删除、运行中 /fork 拦截）；
// ③坞+浮层共享会话流（分叉修复断言）+ role='cli' 历史消息降级展示（PRD §8.3）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, typeInDock, openDock, attachOnFailure, shot, startMockAI, killPid } from './helpers'

const PORT = 9415
const PORT_B = 9416
const PORT_C = 9417
const AI_PORT = 18615
const AI_PORT_B = 18616
const AI_PORT_C = 18617

const messagesOf = (page: import('@playwright/test').Page, vault: string) =>
  page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(vault)}, conversationId: 1 })`)

/** 坞里可见的 aside（专注浮层开着时有两个 aside，浮层那个才可见） */
const visibleAside = `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent !== null) ?? null)()`
/** 会话流结束（停止按钮退场）；回复可见且落库完成 */
const roundDone = (text: string) => `!document.body.innerText.includes('停止') && (${visibleAside}?.innerText ?? '').includes(${JSON.stringify(text)}) ? 'ok' : null`

test('s15a 推理折叠：默认只显摘要行，steps 落库，重启后历史可展开；无旧双模式开关', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s15a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/增量索引原理.md`, '# 增量索引原理\n\n增量索引只重算变化的文件，其余沿用已有向量。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    await openDock(page)
    // AC s15.1：设置区无 简易/详细 双模式开关（源码 grep 零引用在交付说明里核对）
    const modeSwitch = await page.evaluate(`[...document.querySelectorAll('aside button')].some(b => ['详细', '简易'].includes((b.textContent ?? '').trim()))`)
    expect(modeSwitch, '双模式开关已移除').toBeFalsy()

    // AC s15.2：触发工具调用的提问 → 默认只见答案 + 摘要行；点「展开推理」显示步骤，再点收起
    await typeInDock(page, '工具环演示：找一下增量索引的笔记')
    await clickButton(page, '发送')
    const done = await until(page, `!(document.body.innerText.includes('停止')) && (${visibleAside}?.innerText ?? '').includes('已经翻出旧笔记') ? 'done' : null`, 90000, 500)
    expect(done, '工具环轮完成，答案可见').toBe('done')
    expect(log.some(c => c.user.includes('工具环演示')), '打到了假模型').toBeTruthy()
    const summaryLine = await page.evaluate(`(${visibleAside})?.querySelector('[aria-label="步骤摘要"]')?.textContent ?? null`)
    expect(summaryLine, '折叠态摘要行可见').toContain('1 步')
    expect(summaryLine).toContain('1 个工具调用')
    const collapsed = await page.evaluate(`!!(${visibleAside})?.querySelector('[aria-label="工具调用步骤"]')`)
    expect(collapsed, '默认不展开步骤').toBeFalsy()
    const expandBtn = await page.evaluate(`!!(${visibleAside})?.querySelector('button[aria-label="展开推理"]')`)
    expect(expandBtn, '展开推理按钮在消息尾部').toBeTruthy()
    await page.evaluate(`(${visibleAside})?.querySelector('button[aria-label="展开推理"]')?.click()`)
    const expanded = await until(page, `!!(${visibleAside})?.querySelector('[aria-label="工具调用步骤"]') ? 'ok' : null`, 8000, 300)
    expect(expanded, '展开后步骤内联渲染').toBe('ok')
    const stepText = await page.evaluate(`(${visibleAside})?.querySelector('[aria-label="工具调用步骤"]')?.textContent ?? ''`)
    expect(stepText).toContain('nova / search_notes')
    await page.evaluate(`(${visibleAside})?.querySelector('button[aria-label="收起推理"]')?.click()`)
    const collapsedAgain = await until(page, `!(${visibleAside})?.querySelector('[aria-label="工具调用步骤"]') ? 'ok' : null`, 8000, 300)
    expect(collapsedAgain, '再点收起').toBe('ok')
    await shot(page, 's15a-collapsed-ui')

    // AC s15.3：steps 随轮末落库（后端断言），重启后历史消息同样可展开
    const records = (await messagesOf(page, VAULT)) as { role: string; steps: string }[]
    const last = [...records].reverse().find(r => r.role === 'assistant')
    expect(last, 'assistant 消息在库里').toBeTruthy()
    expect(JSON.parse(last!.steps), 'steps 已落库').toEqual([expect.objectContaining({ tool: 'search_notes', server: 'nova' })])

    await killPid(app.child.pid)
    await sleep(4000)
    const appB = await launchApp(PORT_B, home, userdata)
    const pageB = appB.page
    try {
      const openedB = await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      expect(openedB, '重启后库已打开').toBeTruthy()
      await dismissConsent(pageB)
      await openDock(pageB)
      // 打开历史对话（列表第一项；开关与菜单都锚定在坞 aside 里——页面上还有别的 aria-haspopup 按钮）
      await pageB.evaluate(`(${visibleAside})?.querySelector('button[aria-haspopup="menu"]')?.click()`)
      const picked = await until(pageB, `(() => {
        const item = document.querySelector('[aria-label="历史对话"] [role="menuitem"]')
        item?.click()
        return item?.textContent ?? null
      })()`, 10000, 300)
      expect(picked, '历史会话打开').toBeTruthy()
      const histBtn = await until(pageB, `!!(${visibleAside})?.querySelector('button[aria-label="展开推理"]') ? 'ok' : null`, 10000, 300)
      expect(histBtn, '历史消息也有展开按钮（steps 从库读）').toBe('ok')
      await pageB.evaluate(`(${visibleAside})?.querySelector('button[aria-label="展开推理"]')?.click()`)
      const histSteps = await until(pageB, `((${visibleAside})?.querySelector('[aria-label="工具调用步骤"]')?.textContent ?? '').includes('search_notes') ? 'ok' : null`, 8000, 300)
      expect(histSteps, '重启后历史步骤可展开').toBe('ok')
      await shot(pageB, 's15a-history-expand')
    } catch (e) {
      await attachOnFailure(pageB, testInfo)
      throw e
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    await stopAll()
    throw e
  } finally {
    aiSrv.close()
  }
})

test('s15b 三命令语义：/fork（同名技能冲突走内置）、/compact 装配、/btw 收进与删除、运行中 /fork 拦截', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s15b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/增量索引原理.md`, '# 增量索引原理\n\n增量索引只重算变化的文件。\n')
  // 同名技能（id=fork）：命令注册表必须优先（AC s15.8）
  fs.mkdirSync(`${VAULT}/.pi/skills/fork`, { recursive: true })
  fs.writeFileSync(`${VAULT}/.pi/skills/fork/SKILL.md`, '---\nname: Fork\ndescription: 分叉技能演示（不应被 /fork 命中）\ntriggers:\n  - 分叉\n---\n\n【FORK_SKILL】不应注入')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT_B}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT_B, { chatAnswer: '这是默认回答。'.repeat(80) })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    await openDock(page)

    // 空会话 /fork：PRD 文案
    await typeInDock(page, '/fork')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const forkBlocked = await until(page, `(${visibleAside}?.innerText ?? '').includes('当前回合尚未完成，暂不能分叉') ? 'ok' : null`, 10000, 300)
    expect(forkBlocked, '空会话 /fork 给 PRD 文案').toBe('ok')

    // 一轮普通对话（长回答给运行窗口）
    await typeInDock(page, '问一：增量索引是什么')
    await clickButton(page, '发送')
    const round1 = await until(page, roundDone('这是默认回答'), 90000, 500)
    expect(round1, '第一轮完成（含落库）').toBe('ok')
    const convos1 = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(l => l.length)`)) as number
    expect(convos1).toBe(1)

    // 运行中 /fork：拦截（PRD §5）
    await typeInDock(page, '问二：再讲讲全文检索')
    await clickButton(page, '发送')
    const streaming = await until(page, `document.body.innerText.includes('停止') ? 'ok' : null`, 20000, 200)
    expect(streaming, '进入流式窗口').toBe('ok')
    await typeInDock(page, '/fork')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const blocked = await until(page, `(${visibleAside}?.innerText ?? '').includes('当前回合尚未完成，暂不能分叉') ? 'ok' : null`, 10000, 300)
    expect(blocked, '运行中 /fork 被拦截').toBe('ok')
    const streamed = await until(page, roundDone('这是默认回答'), 90000, 500)
    expect(streamed, '第二轮完成').toBe('ok')

    // /fork：新会话创建并打开，同名技能不命中（AC s15.5 / s15.8）
    await typeInDock(page, '/fork')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const forked = await until(page, `(() => {
      const head = (${visibleAside})?.querySelector('button[aria-haspopup="menu"]')
      return head?.textContent.includes('·Fork') ? 'ok' : null
    })()`, 15000, 400)
    expect(forked, '/fork 后自动切到带 Fork 标记的新会话').toBe('ok')
    const convos2 = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(l => l.length)`)) as number
    expect(convos2).toBe(2)
    const list = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(l => l.map(c => c.title))`)) as string[]
    expect(list.some(t => t.includes('·Fork')), '新会话列表项带 Fork 标记').toBeTruthy()
    const forkMsgs = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.length)`)) as number
    const origMsgs = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 1 }).then(l => l.length)`)) as number
    expect(forkMsgs).toBe(origMsgs, '克隆消息数一致')
    expect(origMsgs, '原会话消息数不变').toBeGreaterThan(0)
    // 同名技能未被命中（没有技能 chip，也没有【FORK_SKILL】注入的请求）
    const skillChip = await page.evaluate(`[...document.querySelectorAll('aside span')].some(s => s.textContent === '/Fork')`)
    expect(skillChip, '/fork 走内置命令，不选技能').toBeFalsy()
    expect(log.some(c => c.system.includes('FORK_SKILL')), '同名技能零注入').toBeFalsy()

    // /compact：确认卡 → 摘要落库 + 摘要卡可见；后续提问 prompt 不含被压缩原文（AC s15.6）
    await typeInDock(page, '/compact')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const confirmCard = await until(page, `!!document.querySelector('[aria-label="压缩确认"]') ? 'ok' : null`, 10000, 300)
    expect(confirmCard, '确认卡先出').toBe('ok')
    const confirmText = await page.evaluate(`document.querySelector('[aria-label="压缩确认"]')?.textContent ?? ''`)
    expect(confirmText).toContain('摘要将替换')
    await clickButton(page, '压缩')
    const compacted = await until(page, `(() => {
      const roles = null
      return (${visibleAside}?.querySelector('[aria-label="压缩摘要"]')?.textContent ?? '').includes('压缩摘要：此前讨论了增量索引') ? 'ok' : null
    })()`, 60000, 500)
    expect(compacted, '摘要卡插入会话流').toBe('ok')
    const roles = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.map(r => r.role))`)) as string[]
    expect(roles, 'summary 行落库，原消息全保留').toEqual(['user', 'assistant', 'user', 'assistant', 'summary'])
    // 后续提问：装配只含摘要 + 摘要后消息（被压缩原文不进 prompt）
    await typeInDock(page, '问三：那分词呢')
    await clickButton(page, '发送')
    let postCompact: { user: string } | null = null
    for (let t = 0; t < 60000 && !postCompact; t += 500) {
      postCompact = log.find(c => c.user.includes('问三')) ?? null
      await sleep(500)
    }
    expect(postCompact, '压缩后的提问打到假模型').toBeTruthy()
    expect(postCompact!.user, '装配含摘要标记').toContain('[前文摘要]')
    expect(postCompact!.user, '被压缩原文不再进 prompt').not.toContain('问一：增量索引是什么')
    const doneQ3 = await until(page, roundDone('这是默认回答'), 90000, 500)
    expect(doneQ3, '压缩后回答回到会话流').toBe('ok')
    await shot(page, 's15b-compact')

    // /btw：浮层问答不落库；收进会话落库为旁注轮（可删）（AC s15.7 / 补充节 3）
    const beforeBtw = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.length)`)) as number
    await typeInDock(page, '/btw 旁注问题：什么是反链')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const btwCard = await until(page, `((${visibleAside}?.querySelector('[aria-label="旁注快问"]')?.textContent ?? '')).includes('旁注回答：索引是检索的地基') ? 'ok' : null`, 90000, 500)
    expect(btwCard, '旁注卡片出现且回答可见').toBe('ok')
    const afterBtw = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.length)`)) as number
    expect(afterBtw).toBe(beforeBtw, '旁注回答零落库')
    // 收进会话：落库为带徽标的独立轮
    await page.evaluate(`(${visibleAside}?.querySelector('[aria-label="旁注快问"]')?.querySelector('button') ? null : null, [...(${visibleAside}?.querySelectorAll('[aria-label="旁注快问"] button') ?? [])].find(b => (b.textContent ?? '').trim() === '收进会话')?.click())`)
    const kept = await until(page, `window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.length).then(n => n === ${beforeBtw} + 2 ? 'ok' : null)`, 20000, 400)
    expect(kept, '收进会话落两条消息').toBe('ok')
    const btwBadge = await until(page, `(${visibleAside}?.innerText ?? '').includes('旁注') && (${visibleAside}?.innerText ?? '').includes('收进的旁注问答') ? 'ok' : null`, 10000, 300)
    expect(btwBadge, '旁注徽标可见').toBe('ok')
    // 删除旁注轮：库里删一条（第一条问句），徽标轮可删
    await page.evaluate(`[...(${visibleAside}?.querySelectorAll('button[aria-label="删除旁注"]') ?? [])][0]?.click()`)
    const deleted = await until(page, `window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 2 }).then(l => l.length).then(n => n === ${beforeBtw} + 1 ? 'ok' : null)`, 15000, 400)
    expect(deleted, '旁注轮可删（落库行同步删除）').toBe('ok')
    await shot(page, 's15b-btw')

    // 空会话 /btw：PRD 文案（切到新对话；带问题的 /btw 才立刻触发空会话拦截）
    await page.evaluate(`(${visibleAside})?.querySelector('button[title="新对话"]')?.click()`)
    const newChat = await until(page, `(${visibleAside}?.innerText ?? '').includes('问点什么') ? 'ok' : null`, 10000, 300)
    expect(newChat, '已切到新对话').toBe('ok')
    await typeInDock(page, '/btw 旁注问题：空会话试一下')
    await page.evaluate(`document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const emptyBtw = await until(page, `(${visibleAside}?.innerText ?? '').includes('会话还没有上下文，先发送一条消息再旁注提问') ? 'ok' : null`, 10000, 300)
    expect(emptyBtw, '空会话 /btw 给 PRD 文案').toBe('ok')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})

test('s15c 坞+浮层共享会话流（分叉修复）+ role=cli 历史消息降级展示', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s15c')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/增量索引原理.md`, '# 增量索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT_C}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })
  const { server: aiSrv } = await startMockAI(AI_PORT_C, { chatAnswer: '浮层共享检查的回答正文，两侧应当同见。' })
  const app = await launchApp(PORT_C, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)
    await openDock(page)
    await typeInDock(page, '共享检查：请回答一句话')
    await clickButton(page, '发送')
    const round = await until(page, `(${visibleAside}?.innerText ?? '').includes('浮层共享检查的回答正文') ? 'ok' : null`, 90000, 500)
    expect(round, '对话一轮完成').toBe('ok')

    // 进专注模式（Ctrl+Shift+Enter，全局快捷键）+ Ctrl+J 开浮层：两个 AIPanel 实例同时挂载
    await page.keyboard.press('Control+Shift+Enter')
    const focused = await until(page, `document.querySelector('.nova-focus') ? 'ok' : null`, 20000, 300)
    expect(focused, '专注模式进入').toBe('ok')
    await page.keyboard.press('Control+j')
    const overlay = await until(page, `[...document.querySelectorAll('aside[aria-label="AI 坞"]')].length === 2 ? 'ok' : null`, 20000, 300)
    expect(overlay, '浮层实例挂载（坞仍常驻）').toBe('ok')
    // 浮层发消息：坞（隐藏但挂载）1s 内出现同一条流（分叉修复断言）
    await page.evaluate(`(() => {
      const aside = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent !== null)
      const ta = aside.querySelector('textarea')
      ta.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '浮层发起：增量索引还要注意什么')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.evaluate(`[...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent !== null).querySelector('button') ? (() => {
      const aside = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent !== null)
      ;[...aside.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()
      return true
    })() : false`)
    const shared = await until(page, `(() => {
      const hidden = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent === null)
      return hidden?.innerText.includes('浮层发起：增量索引还要注意什么') ? 'ok' : null
    })()`, 30000, 500)
    expect(shared, '坞侧同帧看到浮层发起的消息（状态共享）').toBe('ok')
    const sharedReply = await until(page, `(() => {
      const hidden = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent === null)
      return !document.body.innerText.includes('停止') && (hidden?.innerText ?? '').includes('浮层共享检查的回答正文') ? 'ok' : null
    })()`, 90000, 500)
    expect(sharedReply, '回复同样落进坞侧（同一会话流，含落库完成）').toBe('ok')
    await shot(page, 's15c-shared')

    // role='cli' 历史消息降级展示（PRD §8.3）：node:sqlite 直写一枚 cli 轮进 ai_messages（模拟历史库遗留），
    // 重开会话后降级为普通文本轮——不崩、无 CLI 徽标（「CLI 注入」前端零命中是交付报告里的 grep 证据）
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(`${VAULT}/.nova/index.db`)
    const convRow = db.prepare('SELECT id FROM ai_conversations ORDER BY id LIMIT 1').get() as { id: number }
    expect(convRow, '会话行在（前面两轮已落库）').toBeTruthy()
    db.prepare("INSERT INTO ai_messages (conversation_id, role, content, cites, created_at) VALUES (?1, 'cli', ?2, '[]', strftime('%s','now'))").run(convRow.id, '历史遗留的 CLI 注入轮正文（降级为普通文本展示）')
    db.close()
    // 重开会话需从库重建：进程内存里该会话消息是旧的 → 强杀后重启实例（沿 s8/s20c 模式），
    // 从列表重开 = loadConversationMessages 从 ai_messages 重建（含遗留 cli 轮）
    killPid(app.child.pid)
    await sleep(4000)
    aiSrv.close()
    const appC = await launchApp(PORT_C, home, userdata)
    const pageC = appC.page
    try {
      await until(pageC, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(pageC)
      await pageC.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]').click()`)
      await until(pageC, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
      await pageC.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes('共享检查'))?.click()`)
      const legacyShown = await until(pageC, `[...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)?.innerText.includes('历史遗留的 CLI 注入轮正文') ? 'ok' : null`, 15000, 300)
      if (!legacyShown) {
        console.log('[s15c-diag] list:', await pageC.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].map(b => (b.textContent ?? '').trim())`))
        console.log('[s15c-diag] pane:', await pageC.evaluate(`[...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)?.innerText.slice(0, 260)`))
        console.log('[s15c-diag] db:', await pageC.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: 1 }).then(l => JSON.stringify(l.map(m => ({ r: m.role, c: m.content.slice(0, 18) }))))`))
      }
      expect(legacyShown, 'role=cli 历史轮正文可见（不崩）').toBe('ok')
      expect(await pageC.evaluate(`!document.querySelector('[aria-label="CLI 注入"]') && ![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)?.innerText.includes('单次 claude Run 注入')`), '无 CLI 徽标（降级为普通文本轮）').toBeTruthy()
      await shot(pageC, 's15c-cli-legacy')
    } catch (e) {
      await attachOnFailure(pageC, testInfo)
      throw e
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
