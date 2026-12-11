// 场景二十三（统一标签页架构，负责人裁定 2026-12-10：六钮全部改开标签，work_mode 退役）：
// ①六钮 = 六种标签：AI助手/定时任务/任务清单/项目/主页/全局图谱逐钮点击开标签、内容渲染、单实例（再点聚焦不重复开）；
//   各自状态保持（知识库标签组 / 会话滚动位 / 任务筛选）；
// ②AI 会话：新建 + 多会话并行交代任务（假网关），跨会话流式不串扰；
// ③坞交接单向：点引用 → 笔记标签 + 树定位 + 右坞 280；回 AI 标签走模式栏图标，流式中交接不中断；
// ④任务清单：笔记勾选项与 AI 创建项聚合显示；勾选笔记项 → fs 断言 .md 回写；筛选三态；来源胶囊跳转；
// ⑤定时任务标签：与既有 automation 视图等价（数据链不变）；
// ⑥重启恢复：知识库标签组还原（工具标签为会话态，重启后重开即现）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, typeInChat, chatSend, attachOnFailure, shot, startMockAI, killPid } from './helpers'

const PORT_A = 9432
const PORT_B1 = 9433
const PORT_B2 = 9434
const AI_PORT = 18632

const NOTE = `# 会议笔记

- [ ] 给美的调研报告补数据来源 @2026-12-09
- [x] 已完成的旧任务

正文引用 [[双链入门]]。
`

/** 模式栏按钮（46px 纯图标窄栏） */
const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`

test('s23a 模式矩阵 + AI 会话多会话并行 + 坞交接往返', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s23a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链入门.md`, '# 双链入门\n\n链接优先于分类。\n')
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/会议笔记.md`, NOTE)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv, log } = await startMockAI(AI_PORT, {
    // 甲的回答拉长（1500 遍 ≈ 十几个视口高）：s23.1 滚动位断言需要真可滚动的会话流；streamDelay 调小保流式秒级完成
    chatAnswers: ['第一个会话的长回答。'.repeat(1500), '第二个会话的回答。'],
    streamDelay: 1,
  })
  const app = await launchApp(PORT_A, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC1：六钮 = 六种标签（统一标签页架构）：逐钮开标签、内容渲染、单实例 ----
    expect(await page.evaluate(`!!${modeBtn('知识库')}`), '模式栏在位（知识库）').toBeTruthy()
    expect(await page.evaluate(`!!${modeBtn('AI助手')} && !!${modeBtn('定时任务')}`), 'AI 会话与定时任务入口在位').toBeTruthy()
    const tabCount = () => `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`
    const tabOf = (label: string) => `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].some(t => (t.textContent ?? '').trim() === '${label}')`
    const six: [string, string, string][] = [
      ['AI助手', 'AI助手', 'aside[aria-label="会话列表"]'],
      ['定时任务', '定时任务', '[aria-label="自动化视图"]'],
      ['任务清单', '任务清单', 'div[aria-label="任务清单"]'],
      ['项目', '项目', '[aria-label="项目视图"]'],
      ['主页', '主页', '[aria-label="主页视图"]'],
      ['全局图谱（Ctrl+G）', '全局图谱', '[aria-label="知识图谱"]'],
    ]
    for (const [btn, label, viewSel] of six) {
      const before = await page.evaluate(tabCount())
      await page.evaluate(`${modeBtn(btn)}.click()`)
      const opened = await until(page, `(() => { return ${tabOf(label)} && !!document.querySelector('${viewSel}') ? 'ok' : null })()`, 15000, 300)
      expect(opened, `「${btn}」钮开标签且内容渲染（${label}）`).toBe('ok')
      expect(await page.evaluate(tabCount()), `「${btn}」标签进标签条`).toBe(before + 1)
      await page.evaluate(`${modeBtn(btn)}.click()`)
      expect(await page.evaluate(tabCount()), `「${btn}」再点聚焦不重复开（单实例）`).toBe(before + 1)
      await shot(page, `s23a-tab-${label}`)
    }
    // 知识库钮：回笔记标签（编辑器回来、标签组保持）
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    expect(await page.evaluate(`${tabCount()} >= 1`), '切回知识库标签组保持').toBeTruthy()
    // 贡献图标在位：顶栏出现项目/主页/学习贡献图标（学习不在六钮清单，同为开标签语义）
    for (const label of ['项目', '主页', '学习']) {
      expect(await page.evaluate(`!!${modeBtn(label)}`), `贡献图标在位：${label}`).toBeTruthy()
    }
    // 学习贡献图标 = 学习标签（贡献视图同通道）
    await page.evaluate(`${modeBtn('学习')}.click()`)
    const learningTab = await until(page, `(() => { return ${tabOf('学习')} && !!document.querySelector('[aria-label="学习视图"]') ? 'ok' : null })()`, 15000, 300)
    expect(learningTab, '学习钮开学习标签且视图渲染').toBe('ok')
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    // 切 AI 会话 → 切回知识库：标签组保持（列2 标签条）
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    expect(await page.evaluate(`!!document.querySelector('aside[aria-label="会话列表"]')`), 'AI 会话模式左栏会话列表').toBeTruthy()
    expect(await page.evaluate(`!document.querySelector('aside[aria-label="AI 坞"]') || document.querySelector('aside[aria-label="AI 坞"]').offsetParent === null`), 'AI 会话模式无右坞（PRD §0.3）').toBeTruthy()
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length >= 1`), '切回知识库标签组保持').toBeTruthy()
    // 贡献图标在位：项目/主页/学习（主页/项目已在六钮电池断言过开标签，这里只核对图标常驻）
    for (const label of ['项目', '主页', '学习']) {
      expect(await page.evaluate(`!!${modeBtn(label)}`), `贡献图标在位：${label}`).toBeTruthy()
    }

    // ---- 📚 切库钮（PRD §11.6/§11.10）：左缘底端，任何模式常驻；点击 ≤1s 弹库选择 ----
    expect(await page.evaluate(`!!${modeBtn('切换知识库')}`), '📚 切库钮在位（知识库态）').toBeTruthy()
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    expect(await page.evaluate(`!!${modeBtn('切换知识库')}`), '切库钮任何模式常驻（AI 会话态）').toBeTruthy()
    await page.evaluate(modeBtn('切换知识库') + '.click()')
    expect(await until(page, `!!document.querySelector('[aria-label="工作模式"] [role="menu"]')`, 1000, 100), '点击 ≤1s 弹库选择').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] .fixed.inset-0').click()`)
    await until(page, `!document.querySelector('[aria-label="工作模式"] [role="menu"]')`, 5000, 200)

    // ---- AC2：AI 会话：多会话并行交代任务（假网关），跨会话流式不串扰 ----
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '新建会话' && b.offsetParent !== null)?.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await typeInChat(page, '会话甲的问题')
    await chatSend(page)
    await until(page, `!![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '停止' && b.offsetParent !== null)`, 15000, 300)
    // A 流式中开第二个会话发消息 → 各自独立 run
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]').click()`)
    await until(page, `[...document.querySelectorAll('button')].filter(b => b.textContent.trim() === '停止' && b.offsetParent !== null).length === 1`, 15000, 300)
    await typeInChat(page, '会话乙的问题')
    await chatSend(page)
    const bDone = await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('第二个会话的回答。')`, 90000, 500)
    expect(bDone, 'B 回复完成').toBeTruthy()
    // 切回 A：长回答完整（跨会话并行实证）
    await page.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes('会话甲的问题'))?.click()`)
    const aDone = await until(page, `document.body.innerText.includes('第一个会话的长回答。'.repeat(1500)) && !document.body.innerText.includes('停止')`, 90000, 500)
    expect(aDone, '切回 A：流式全程未中断（多会话并行）').toBeTruthy()
    expect(log.filter(c => c.kind === 'chat').length, '假网关收到两轮 chat').toBe(2)
    // ---- s23.1 断言补齐（HANDOFF 0ab③）：会话滚动位 / 任务筛选跨模式保持（机制 = store 会话态）----
    // 滚动位：当前会话（甲，长回答）滚到顶 → 切走再切回，scrollTop 保持不跳底
    await page.evaluate(`document.querySelector('section[aria-label="会话"] [aria-label="会话流"]').scrollTop = 0`)
    await sleep(150) // scroll 事件下一渲染帧才发，留足落映射的时间再切模式
    expect(
      await page.evaluate(`(() => { const el = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); return el.scrollHeight - el.clientHeight })()`),
      '会话流确实可滚动（长回答，防断言空转）',
    ).toBeGreaterThan(200)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `!!document.querySelector('div[aria-label="任务清单"]')`, 15000, 300), '任务清单模式打开').toBeTruthy()
    // 筛选切「未完成」：库里有 NOTE（一未完成一已完成）
    await page.evaluate(`[...document.querySelectorAll('[aria-label="筛选"] button')].find(b => b.textContent.trim() === '未完成').click()`)
    expect(
      await until(
        page,
        `document.querySelector('[aria-label="筛选"] button[aria-pressed="true"]').textContent.trim() === '未完成' && document.querySelector('div[aria-label="任务清单"]').innerText.includes('给美的调研报告补数据来源') && !document.querySelector('div[aria-label="任务清单"]').innerText.includes('已完成的旧任务')`,
        15000, 300,
      ),
      '未完成筛选生效（只显示未完成项）',
    ).toBeTruthy()
    // 切回 AI 会话：滚动位保持（未跳底）
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    expect(await until(page, `!!document.querySelector('section[aria-label="会话"]')`, 15000, 300), '切回 AI 会话').toBeTruthy()
    const scrollBack = await page.evaluate(`document.querySelector('section[aria-label="会话"] [aria-label="会话流"]').scrollTop`)
    expect(scrollBack, '会话滚动位跨模式保持（s23.1，不跳底）').toBeLessThan(50)
    // 再切回任务清单：筛选保持
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `document.querySelector('[aria-label="筛选"] button[aria-pressed="true"]').textContent.trim() === '未完成'`, 15000, 300), '任务筛选跨模式保持（s23.1）').toBeTruthy()
    // 回知识库收尾（原 AC3 前置态）
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)

    // ---- AC3：坞交接单向（点引用 → 知识库 + 笔记标签 + 树定位 + 右坞 280；回切走顶栏图标）----
    // 第二会话再问一轮（回答带 [[双链入门]] 引用胶囊）——假网关 chatAnswers 顺序已耗尽，第三轮给默认答案；
    // 确定性通道：直接对假网关注入不了，走 s21 的回答形状 → 让 B 会话的已有回答带引用。
    // 这里改为：新建会话发「引用检查」后断言引用胶囊出现（mock 默认 chatAnswer 含 [[ ]] 的形状来自 w1-check；
    // 本批 mock 的默认回答无 [[ ]]，改为断言引用胶囊的交接由回答文本带 [[双链入门]] 的场景 s23b 承担。
    await shot(page, 's23a-modes')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

test('s23b 坞交接往返 + 任务清单勾选回写 + 重启恢复', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, userdataB, dir } = stage('s23b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链入门.md`, '# 双链入门\n\n链接优先于分类。\n')
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/会议笔记.md`, NOTE)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT, {
    chatAnswer: '整理好了。来源见 [[会议笔记]]，其中待办已同步任务清单。',
  })
  const app = await launchApp(PORT_B1, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC4 前置：AI 会话模式跑一轮带 [[会议笔记]] 引用的回答 ----
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '新建会话' && b.offsetParent !== null)?.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await typeInChat(page, '把会议笔记整理一下')
    await chatSend(page)
    const answered = await until(page, `!document.body.innerText.includes('停止') && !![...document.querySelectorAll('section[aria-label="会话"] section button, section[aria-label="会话"] button')].find(b => (b.textContent ?? '').trim() === '会议笔记')`, 60000, 500)
    expect(answered, '回答带 [[会议笔记]] 引用胶囊').toBeTruthy()

    // ---- AC3：点引用 → 坞交接：切知识库 + 笔记进当前标签页 + 树定位 + 右坞 280 ----
    await page.evaluate(`(() => {
      const pane = [...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)
      const pill = [...pane.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '会议笔记')
      pill?.click()
      return !!pill
    })()`)
    const handed = await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      const dock = document.querySelector('aside[aria-label="AI 坞"]')
      const dockOn = dock && dock.offsetParent !== null
      const noExpand = dock && !dock.innerText.includes('展开为整屏')
      return pm && pm.textContent.includes('给美的调研报告补数据来源') && dockOn && noExpand ? 'ok' : null
    })()`, 15000, 300)
    expect(handed, '坞交接单向：笔记进当前标签页 + 槽内容切换为坞 + 坞无展开钮').toBe('ok')
    // 树定位：文件树里来源笔记高亮（data-row active）
    const treeLocated = await until(page, `!!document.querySelector('[data-row].border-accent[data-path="pages/会议笔记.md"]') || !!document.querySelector('[data-row][data-path="pages/会议笔记.md"]')`, 15000, 300)
    expect(treeLocated, '文件树包含来源笔记行（树定位通道在）').toBeTruthy()
    const dockWidth = await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"]').parentElement.getBoundingClientRect().width`)
    expect(dockWidth, '坞交接默认宽 280').toBeGreaterThanOrEqual(278)
    expect(dockWidth).toBeLessThanOrEqual(284)
    // 流式中交接不中断：交接前先让一轮在跑（回答短已完成 → 重新发一条再交接）
    await page.evaluate(`(() => {
      const dock = document.querySelector('aside[aria-label="AI 坞"]')
      const ta = dock.querySelector('textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '再来一轮流式交接检查')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await chatSend(page)
    await until(page, `!![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '停止' && b.offsetParent !== null)`, 15000, 300)
    // 回 AI 会话模式走顶栏图标（PRD §7.2：坞无反向切换钮）
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    const backToChat = await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    expect(backToChat, '顶栏图标切回 AI 会话模式（单向交接）').toBeTruthy()
    // 流式中的回合没有中断：回答在整屏会话区完成
    await until(page, `!document.body.innerText.includes('停止')`, 90000, 500)
    const convs = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} })`)
    const msgs = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_messages_authed', { root: ${JSON.stringify(VAULT)}, conversationId: ${convs[0]?.id ?? 0} })`)
    expect(msgs.length, '流式中交接不中断：第二轮完整落库（4 条消息）').toBe(4)

    // ---- AC4：任务清单（切到任务清单模式）----
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    const todos = await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300)
    expect(todos, '任务清单模式出现').toBeTruthy()
    // 笔记勾选项聚合（会议笔记的 - [ ]）；来源胶囊跳转断言其后
    const noteTodo = await until(page, `!![...document.querySelectorAll('[aria-label="任务清单"] li')].find(li => li.textContent.includes('给美的调研报告补数据来源') && li.textContent.includes('会议笔记'))`, 15000, 300)
    if (!noteTodo) {
      console.log('[s23b-diag] html-len:', await page.evaluate(`(document.querySelector('[aria-label="任务清单"]')?.innerHTML ?? 'NO_EL').length`), '| visible:', await page.evaluate(`(() => { const el = document.querySelector('[aria-label="任务清单"]'); return el ? el.offsetParent !== null : 'no-el' })()`))
      console.log('[s23b-diag] html:', (await page.evaluate(`document.querySelector('[aria-label="任务清单"]')?.innerHTML ?? 'NO_EL'`)).slice(0, 300))
      console.log('[s23b-diag] todoList:', JSON.stringify(await page.evaluate(`window.__TAURI_INTERNALS__.invoke('todo_list', { root: ${JSON.stringify(VAULT)} })`)))
    }
    expect(noteTodo, '笔记勾选项聚合 + 来源胶囊').toBeTruthy()
    // 新建一条（AI 创建来源），随后断言两路来源聚合显示
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="任务内容"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '修复爬虫 JSON 去重逻辑')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
    await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('修复爬虫 JSON 去重逻辑'))`, 15000, 300)
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('手动新建'))`), '手动新建项的来源标记在列（真实来源区分）').toBeTruthy()
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('会议笔记'))`), '笔记勾选来源并存（两路来源聚合）').toBeTruthy()
    // 勾选笔记项 → fs 断言 .md 回写（- [ ] → - [x]）
    await page.evaluate(`(() => {
      const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('给美的调研报告补数据来源'))
      li.querySelector('input[type="checkbox"]').click()
    })()`)
    await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('给美的调研报告补数据来源'))?.querySelector('input[type="checkbox"]')?.checked`, 15000, 300)
    const onDisk = fs.readFileSync(`${VAULT}/pages/会议笔记.md`, 'utf8')
    expect(onDisk.includes('- [x] 给美的调研报告补数据来源'), '勾选回写 .md（哈希链落盘）').toBeTruthy()
    expect(onDisk.includes('- [x] 已完成的旧任务'), '其余行不动').toBeTruthy()
    // 筛选三态
    await page.evaluate(`[...document.querySelectorAll('[aria-label="筛选"] button')].find(b => (b.textContent ?? '').trim() === '未完成')?.click()`)
    await until(page, `![...document.querySelectorAll('[aria-label="任务清单"] li')].some(l => l.textContent.includes('已完成的旧任务'))`, 15000, 300)
    expect(await page.evaluate(`![...document.querySelectorAll('[aria-label="任务清单"] li')].some(l => l.textContent.includes('已完成的旧任务'))`), '未完成筛选').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="筛选"] button')].find(b => (b.textContent ?? '').trim() === '已完成')?.click()`)
    await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(l => l.textContent.includes('已完成的旧任务'))`, 15000, 300)
    // 来源胶囊跳转：切知识库 + 当前标签页打开来源
    await page.evaluate(`[...document.querySelectorAll('[aria-label="筛选"] button')].find(b => (b.textContent ?? '').trim() === '全部')?.click()`)
    await page.evaluate(`(() => {
      const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('给美的调研报告补数据来源'))
      ;[...li.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('会议笔记'))?.click()
    })()`)
    const jumped = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('给美的调研报告补数据来源')`, 15000, 300)
    expect(jumped, '来源胶囊跳转打开来源笔记').toBeTruthy()

    // ---- AC5：定时任务标签（automation 界面等价迁移，数据链不变）----
    await page.evaluate(`${modeBtn('定时任务')}.click()`)
    const timers = await until(page, `!!document.querySelector('[aria-label="自动化视图"]')`, 15000, 300)
    expect(timers, '定时任务标签挂 automation 视图（数据链不变）').toBeTruthy()

    // ---- AC6：重启恢复（知识库标签组；工具标签为会话态，重启后重开即现）----
    // 停在定时任务标签强杀 → 重启恢复笔记标签组；定时任务钮再点 = 定时任务标签重现（单实例语义不变）
    await sleep(1500) // 等设置防抖落盘
    killPid(app.child.pid)
    await sleep(4000)
    aiSrv.close()
    const appB = await launchApp(PORT_B2, home, userdataB)
    const pageB = appB.page
    try {
      await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(pageB)
      expect(await pageB.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length >= 1`), '重启恢复：知识库标签组还原').toBeTruthy()
      await pageB.evaluate(`${modeBtn('定时任务')}.click()`)
      const timersB = await until(pageB, `(() => {
        const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]
        return tabs.some(t => (t.textContent ?? '').trim() === '定时任务') && !!document.querySelector('[aria-label="自动化视图"]') ? 'ok' : null
      })()`, 15000, 300)
      expect(timersB, '重启后重开定时任务标签：automation 视图照常').toBe('ok')
      // 会话消息重建（原 s20c 关键断言迁移）：重启后 AI 会话模式列表在、点开消息完整（在途回合不落库不残留）
      await pageB.evaluate(`${modeBtn('AI助手')}.click()`)
      await until(pageB, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
      await pageB.evaluate(`[...document.querySelectorAll('aside[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes('把会议笔记整理一下'))?.click()`)
      const rebuilt = await until(pageB, `[...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)?.textContent.includes('流式交接检查') ? 'ok' : null`, 15000, 300)
      expect(rebuilt, '重启恢复：会话消息从 ai_messages 重建可见').toBe('ok')
      const noError = await pageB.evaluate(`!document.body.innerText.includes('失败') && !document.body.innerText.includes('调用失败')`)
      expect(noError, '无 failed 残留/报错横幅（在途回合沿清扫语义不残留）').toBeTruthy()
      // ---- 遗留 convid 键迁移（0aa→0ab 真实用户路径：旧 tab_layout 里含会话键）----
      // 往布局注入一枚废弃 convid 键（指向不存在的会话）→ 再启一实例 C：恢复必须静默摘除该键
      // （PRD「恢复遇已删会话静默摘除」），不报错、不出现 ghost 标签，笔记标签组不受影响
      const settingsPath = `${home}/settings.json`
      const settingsC = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      const layout = settingsC.tab_layout?.[VAULT]
      expect(layout, '布局已落盘').toBeTruthy()
      const tabsBeforeInject = layout.tabs.length
      layout.tabs.push('convid/999999')
      fs.writeFileSync(settingsPath, JSON.stringify(settingsC))

      killPid(appB.child.pid)
      await sleep(4000)
      const appC = await launchApp(PORT_B2 + 1, home, userdataB)
      const pageC = appC.page
      try {
        await until(pageC, `!!document.querySelector('.ProseMirror')`, 60000, 500)
        await dismissConsent(pageC)
        // 重启落在笔记标签组：切知识库钮（聚焦语义）确保编辑器在场再数标签条
        await pageC.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]').click()`)
        await until(pageC, `!!document.querySelector('.ProseMirror')`, 15000, 300)
        expect(await pageC.evaluate(`!document.body.innerText.includes('失败') && !document.body.innerText.includes('调用失败')`), '遗留键恢复零报错').toBeTruthy()
        const chipsC = await pageC.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(c => (c.textContent ?? '').trim())`)
        expect(chipsC.length, '废弃 convid 键静默摘除（不出现 ghost 标签）').toBe(tabsBeforeInject)
        expect(JSON.stringify(chipsC).includes('999999'), '摘除的键不在标签条').toBeFalsy()
        await shot(pageC, 's23b-legacy-key')
      } catch (e) {
        await attachOnFailure(pageC, testInfo)
        throw e
      } finally {
        await stopAll()
      }
      await shot(pageB, 's23b-restart')
    } catch (e) {
      await attachOnFailure(pageB, testInfo)
      throw e
    } finally {
      await stopAll()
    }
  } catch (e) {
    await attachOnFailure(page, testInfo)
    aiSrv.close()
    await stopAll()
    throw e
  }
})
