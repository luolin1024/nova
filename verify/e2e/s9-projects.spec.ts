// 场景九（Projects/Tasks MVP，PRD docs/prd/2026-12-06-Projects-Tasks-MVP-PRD.md 验收 9/10/11/12）：
// 建项目 → 建任务 → 看板拖拽改状态 → 日历月视图按 due_date 可见 → 时间线有记录 → 关联文档 →
// AI 拆解（未确认任务数为 0，确认后落任务）→ AI 周报另存（知识库出现 md 且自动关联）→ 我的任务聚合。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9409
const AI_PORT = 18609
const PROJECT = '索引重构'
const DOC_TITLE = '增量索引原理'
const pad = (n: number) => String(n).padStart(2, '0')

/** 打开项目视图（顶栏贡献图标 → 项目任务卡「打开视图」） */
async function openProjects(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]').click()`)
  const ok = await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
  expect(ok, '项目视图打开（顶栏贡献图标直达）').toBeTruthy()
}

/** 看板拖拽：对卡片与列合成 HTML5 DnD 事件（CDP 驱动的页面里原生拖不出去，合成事件走同一 DnD 管线） */
async function dragCard(page: import('@playwright/test').Page, title: string, toStatus: string) {
  return page.evaluate(
    `(() => {
      const card = [...document.querySelectorAll('[aria-label="看板"] [draggable="true"]')].find(c => c.textContent.includes(${JSON.stringify(title)}))
      const col = document.querySelector('[aria-label="看板"] [data-status="${toStatus}"]')
      if (!card || !col) return 'missing'
      const dt = new DataTransfer()
      card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      col.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
      col.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      return 'ok'
    })()`,
  )
}

/** 在看板「待办」列的行内输入建一个任务（聚焦 → 输入 → 回车提交） */
async function typeNewTask(page: import('@playwright/test').Page, title: string) {
  const typed = await page.evaluate(
    `(() => {
      const input = document.querySelector('[aria-label="任务标题"]')
      if (!input) return 'no-input'
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(title)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return 'ok'
    })()`,
  )
  expect(typed, '任务输入框在待办列').toBe('ok')
}

const tabBtn = (page: import('@playwright/test').Page, name: string) =>
  page.evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(name)})?.click()`)

const taskCount = (page: import('@playwright/test').Page, vault: string) =>
  page.evaluate(`window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(vault)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(l => l.length)`)

test('projects 全流程：建项目→任务→看板拖拽→日历→时间线→关联文档→AI 拆解与周报', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s9')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/${DOC_TITLE}.md`, `# ${DOC_TITLE}\n\n增量索引只重算变化的文件。\n`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, {
    base_url: `http://127.0.0.1:${AI_PORT}/v1`,
    chat_model: 'mock-chat',
    embed_model: 'mock-embed',
    offline: false,
  })

  const { server: aiSrv, log } = await startMockAI(AI_PORT, {
    // 总结/建议这类普通补全走 chat 分支；拆解走 breakdown 分支（helpers 固定形状）
    chatAnswer: '## 本周完成\n\n- 数据层五表收口，活动时间线由命令层写入。\n\n## 风险与下一步\n\n无阻塞。',
  })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- 建项目 ----
    await openProjects(page)
    await clickButton(page, '新建项目')
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="项目名称"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(PROJECT)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`,
    )
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '创建')?.click()`)
    const detail = await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    expect(detail, '项目详情页打开').toBeTruthy()
    await shot(page, 's9-project-created')

    // ---- 建任务（看板 待办列行内输入）----
    await typeNewTask(page, '迁移读取路径')
    const cardInTodo = await until(
      page,
      `[...document.querySelectorAll('[data-status="todo"] [draggable="true"]')].some(c => c.textContent.includes('迁移读取路径')) ? 'ok' : null`,
      15000,
      300,
    )
    expect(cardInTodo, '任务卡片出现在待办列').toBe('ok')
    await typeNewTask(page, '回归压测')
    await until(page, `[...document.querySelectorAll('[data-status="todo"] [draggable="true"]')].length >= 2 ? 'ok' : null`, 15000, 300)
    await shot(page, 's9-kanban')

    // ---- 看板拖拽改状态（todo → doing）----
    expect(await dragCard(page, '迁移读取路径', 'doing')).toBe('ok')
    const inDoing = await until(
      page,
      `[...document.querySelectorAll('[data-status="doing"] [draggable="true"]')].some(c => c.textContent.includes('迁移读取路径')) ? 'ok' : null`,
      15000,
      300,
    )
    expect(inDoing, '拖拽后卡片进入进行中列').toBe('ok')

    // ---- 截止日期（E2E 直发命令层数据链；UI 的日期编辑沿卡片表单，数据链同一条）----
    const now = new Date()
    const dueStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-15`
    const dueSet = await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(VAULT)}, projectId: null, status: null, dueFrom: null, dueTo: null })
        .then(list => {
          const t = list.find(x => x.title === '回归压测')
          return window.__TAURI_INTERNALS__.invoke('task_patch', { root: ${JSON.stringify(VAULT)}, id: t.id, patch: { due_date: ${JSON.stringify(dueStr)} } }).then(() => t.id)
        })`,
    )
    expect(dueSet, '截止日期写入').toBeTruthy()
    // 直发绕过了界面状态：切走（→知识库）再切回（→项目视图，组件重挂载 = 重新拉取），再进项目
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]').click()`)
    const backToKnowledge = await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    expect(backToKnowledge, '切回知识库视图').toBeTruthy()
    await openProjects(page)
    const backToProjects = await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
    expect(backToProjects, '再次进入项目视图').toBeTruthy()
    await page.evaluate(
      `(() => {
        const card = [...document.querySelectorAll('[aria-label="项目视图"] li button')].find(b => b.textContent.includes(${JSON.stringify(PROJECT)}))
        card?.click()
        return !!card
      })()`,
    )
    const detailAgain = await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    expect(detailAgain, '重新进入项目详情').toBeTruthy()

    // ---- 日历月视图：当月格子按 due_date 展示任务（PRD 验收 9）----
    await tabBtn(page, '日历')
    const calHit = await until(
      page,
      `[...document.querySelectorAll('[aria-label="日历"] [data-date]')].some(cell => cell.textContent.includes('回归压测')) ? 'ok' : null`,
      15000,
      300,
    )
    expect(calHit, '日历当月格子按 due_date 展示任务').toBe('ok')
    await shot(page, 's9-calendar')

    // ---- 时间线有记录（创建 + 拖拽的状态变更都是 Rust 写的）----
    await tabBtn(page, '时间线')
    const tl = await until(
      page,
      `(() => {
        const t = document.querySelector('[aria-label="时间线"]')
        return t && t.textContent.includes('状态变更') && t.textContent.includes('创建了项目') ? 'ok' : null
      })()`,
      15000,
      300,
    )
    expect(tl, '时间线有创建与状态变更记录').toBe('ok')
    await shot(page, 's9-timeline')

    // ---- 关联文档（不复制文件）----
    await tabBtn(page, '文档')
    await page.evaluate(`(() => {
      const sel = document.querySelector('[aria-label="选择文档"]')
      const opt = [...sel.options].find(o => o.value.includes(${JSON.stringify(DOC_TITLE)}))
      if (!opt) return 'missing'
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(sel, opt.value)
      sel.dispatchEvent(new Event('change', { bubbles: true }))
      return 'ok'
    })()`)
    await clickButton(page, '关联文档')
    const linked = await until(
      page,
      `[...document.querySelectorAll('[aria-label="文档关联"] li')].some(li => li.textContent.includes(${JSON.stringify(DOC_TITLE)})) ? 'ok' : null`,
      15000,
      300,
    )
    expect(linked, '文档关联成功').toBe('ok')
    expect(fs.existsSync(`${VAULT}/pages/${DOC_TITLE}.md`), '关联不复制文件').toBe(true)

    // ---- AI 拆解：未确认零落库（PRD 验收 11），确认后批量落任务 ----
    const before = Number(await taskCount(page, VAULT))
    await tabBtn(page, 'AI 助手')
    await clickButton(page, 'AI 拆解目标')
    const sugs = await until(page, `!!document.querySelector('[aria-label="AI 助手"] [type="checkbox"]')`, 60000, 500)
    expect(sugs, '拆解建议卡片出现').toBeTruthy()
    await shot(page, 's9-breakdown')
    const midCount = Number(await taskCount(page, VAULT))
    expect(midCount, '未确认不产生任何任务行').toBe(before)
    await clickButton(page, '创建所选任务（3）')
    // 等终态：连续两次读数一致才算落定（避免写入中途快照）
    let after = midCount
    let stable = 0
    for (let t = 0; t < 20000 && stable < 2; t += 400) {
      const now = Number(await taskCount(page, VAULT))
      stable = now === after ? stable + 1 : 0
      after = now
      await sleep(400)
    }
    expect(after, '确认后批量落任务').toBe(before + 3)
    expect(log.some(c => c.kind === 'breakdown' && c.user.includes('拆成 3 到 8 条')), '拆解打到假模型').toBe(true)

    // ---- AI 进度总结：确认后知识库出现 md 且自动关联（PRD 验收 12）----
    await clickButton(page, '生成本周总结')
    const sumReady = await until(
      page,
      `[...document.querySelectorAll('[aria-label="AI 助手"] pre')].some(p => p.textContent.includes('本周完成')) ? 'ok' : null`,
      60000,
      500,
    )
    expect(sumReady, '总结草稿出现').toBe('ok')
    await clickButton(page, '另存到知识库并关联')
    const summaryPath = `${VAULT}/pages/${PROJECT} 进度总结.md`
    let saved = ''
    for (let t = 0; t < 30000 && !saved; t += 500) {
      if (fs.existsSync(summaryPath)) saved = fs.readFileSync(summaryPath, 'utf8')
      await sleep(500)
    }
    expect(saved, '周报另存为知识库笔记').toContain('本周完成')
    const docsAfter = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('project_list', { root: ${JSON.stringify(VAULT)} }).then(ps => {
        const p = ps.find(x => x.name === ${JSON.stringify(PROJECT)})
        return window.__TAURI_INTERNALS__.invoke('project_list_docs', { root: ${JSON.stringify(VAULT)}, id: p.id }).then(docs =>
          window.__TAURI_INTERNALS__.invoke('project_list_activity', { root: ${JSON.stringify(VAULT)}, id: p.id, limit: 100, offset: 0 }).then(acts => ({ docs, kinds: acts.map(a => a.kind) })))
      })`,
    )) as { docs: string[]; kinds: string[] }
    expect(docsAfter.docs.some(d => d.includes('进度总结')), '周报自动关联本项目').toBe(true)
    expect(docsAfter.kinds.filter(k => k === 'doc_changed').length, '周报关联写 doc_changed').toBeGreaterThanOrEqual(2)
    await shot(page, 's9-summary-saved')

    // ---- 我的任务聚合（PRD 验收 10）：建一条未归属任务，列表页聚合可见；项目内只显本项目 ----
    await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('task_create', { root: ${JSON.stringify(VAULT)}, projectId: '', title: '换个键盘', notes: '', priority: 'medium', dueDate: '', parentId: '' })`,
    )
    // 直发后切走再切回（组件重挂载 = 重新拉取），回列表页
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]').click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await openProjects(page)
    const listAgain = await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
    expect(listAgain, '回到项目列表页').toBeTruthy()
    const mine = await until(
      page,
      `(() => {
        const v = document.querySelector('[aria-label="项目视图"]')
        return v && v.textContent.includes('我的任务') && v.textContent.includes('换个键盘') ? 'ok' : null
      })()`,
      15000,
      300,
    )
    expect(mine, '我的任务分区聚合未归属任务').toBe('ok')
    const card = await until(
      page,
      `(() => {
        const c = [...document.querySelectorAll('[aria-label="项目视图"] li button')].find(b => b.textContent.includes(${JSON.stringify(PROJECT)}))
        return c ? c.textContent : null
      })()`,
      15000,
      300,
    )
    expect(String(card), '项目卡片只聚合本项目任务（2 手建 + 3 AI）').toContain('0/5')
    await shot(page, 's9-list')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
