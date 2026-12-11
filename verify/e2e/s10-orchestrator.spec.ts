// 场景十（Work OS 第一闭环 / Agent Orchestrator MVP，docs/architecture/work-os.md §J-4 验收）：
// 建项目 → 建任务 → 发起运行 → Plan 确认（可编辑 JSON 的闸门）→（假端点执行）→ 成果落盘 →
// 反馈 → 经验确认（防污染红线：确认前零 memories 行）→ 新建第二任务的运行 Context 含该经验。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9410
const AI_PORT = 18610
const PROJECT = '索引重构'
const TASK = '迁移读取路径'
const GOAL = '把读取路径迁移到增量索引'
const DOC_TITLE = '增量索引原理'

/** 项目视图 → 项目详情 → 运行分区（沿用 s9 的导航方式） */
async function openProjects(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]').click()`)
  const ok = await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
  expect(ok, '项目视图打开（顶栏贡献图标直达）').toBeTruthy()
}

const tabBtn = (page: import('@playwright/test').Page, name: string) =>
  page.evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(name)})?.click()`)

test('orchestrator 全闭环：运行→计划确认→执行→成果→反馈→经验确认→新任务召回该经验', async ({}, testInfo) => {
  test.setTimeout(600_000)
  // stage 名 s10c：2026-12-10 一轮被强杀的批在旧 `s10/` 阶段目录上留了不可清的句柄锁
  //（index.db 持有者进程已死、句柄仍在，rm/改名均 EPERM），换名绕开（与 s11c 同因，旧目录待重启后清）
  const { home, userdata, dir } = stage('s10c')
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
    chatAnswer: '## 执行完成\n\n读取路径已切换到增量索引，未变化的文件不再重新分词。',
  })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page

  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- 建项目 + 建任务（沿 s9 的路径）----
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
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="任务标题"]')
        input.focus()
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(TASK)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        return true
      })()`,
    )
    const cardIn = await until(
      page,
      `[...document.querySelectorAll('[data-status="todo"] [draggable="true"]')].some(c => c.textContent.includes(${JSON.stringify(TASK)})) ? 'ok' : null`,
      15000,
      300,
    )
    expect(cardIn, '任务卡片出现').toBe('ok')

    // ---- 发起运行 + 生成计划（命令直发，沿 s9 的数据链驱动；Plan 调用打假端点）----
    const ids = (await page.evaluate(
      `(() => {
        const root = ${JSON.stringify(VAULT)}
        return Promise.all([window.__TAURI_INTERNALS__.invoke('project_list', { root }), window.__TAURI_INTERNALS__.invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })])
          .then(([ps, ts]) => ({ projectId: ps.find(p => p.name === ${JSON.stringify(PROJECT)}).id, taskId: ts.find(t => t.title === ${JSON.stringify(TASK)}).id }))
      })()`,
    )) as { projectId: string; taskId: string }
    expect(ids.projectId, '项目 id').toBeTruthy()
    expect(ids.taskId, '任务 id').toBeTruthy()

    const created = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('run_create', { root: ${JSON.stringify(VAULT)}, projectId: ${JSON.stringify(ids.projectId)}, taskId: ${JSON.stringify(ids.taskId)}, goal: ${JSON.stringify(GOAL)} })`,
    )) as { id: string; state: string }
    expect(created.state, '发起即 Created').toBe('created')
    // 防污染前置断言：确认门之前全库零经验行
    expect(await page.evaluate(`window.__TAURI_INTERNALS__.invoke('memory_list', { root: ${JSON.stringify(VAULT)}, runId: null })`), '初始零经验').toEqual([])

    const planned = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('run_plan', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(created.id)} }).catch(e => ({ error: String(e) }))`)) as {
      state?: string
      plan?: { steps: unknown[] }
      context_refs?: { kind: string }[]
      error?: string
    }
    expect(planned.state, '计划停在待确认闸门').toBe('waiting_approval')
    expect((planned.plan?.steps ?? []).length, '计划含步骤').toBeGreaterThanOrEqual(2)
    const planCalls = log.filter(c => c.kind === 'plan')
    expect(planCalls.length, 'Plan 打到假端点').toBe(1)
    expect(planCalls[0].user.includes('产出执行计划'), '计划识别锚在提示词里').toBe(true)
    await shot(page, 's10-planned')

    // ---- UI：运行分区出现计划卡 → 确认并执行（假端点跑 Pi 工具环）----
    await tabBtn(page, '运行')
    const planCard = await until(
      page,
      `(() => {
        const panel = document.querySelector('[aria-label="运行"]')
        return panel && panel.textContent.includes('执行计划') && !!panel.querySelector('[aria-label="计划编辑"]') ? 'ok' : null
      })()`,
      30000,
      500,
    )
    expect(planCard, '计划确认卡出现（可编辑 JSON）').toBe('ok')
    await shot(page, 's10-plan-card')
    await clickButton(page, '确认并执行')

    // 执行 → verifying（成果索引中）→ 交付落盘 → waiting_review；期间 steps 增量、artifacts 登记
    const delivered = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(created.id)} }).then(r => r && r.state === 'waiting_review' ? 'ok' : null)`,
      120000,
      1000,
    )
    expect(delivered, '执行后到达反馈闸门（waiting_review）').toBe('ok')
    const executed = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(created.id)} })`)) as {
      steps: { kind: string }[]
      artifact_paths: string[]
      output_text: string
    }
    expect(executed.steps.length, '步骤增量落库（计划/开始执行/交付）').toBeGreaterThanOrEqual(2)
    expect(executed.output_text, '执行输出回写').toContain('读取路径已切换')
    const artifactRel = executed.artifact_paths[0] ?? ''
    expect(artifactRel, 'artifacts 登记了成果路径').toContain('.md')
    expect(fs.existsSync(`${VAULT}/${artifactRel}`), '成果 md 真实落盘').toBe(true)
    expect(fs.readFileSync(`${VAULT}/${artifactRel}`, 'utf8'), '成果正文 = 执行输出').toContain('增量索引')
    await shot(page, 's10-delivered')

    // ---- Home 视图：完成未确认的运行出现在「待确认的经验」块 ----
    // 主页 = 顶栏贡献图标直达（贡献点 v0）
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]').click()`)
    const homePending = await until(
      page,
      `(() => {
        const v = document.querySelector('[aria-label="主页视图"]')
        return v && v.textContent.includes('待确认的经验') && v.textContent.includes(${JSON.stringify(GOAL)}) ? 'ok' : null
      })()`,
      15000,
      400,
    )
    expect(homePending, 'Home 的待确认经验块列出该运行').toBe('ok')
    await shot(page, 's10-home')

    // ---- 反馈 → 提炼经验 → 确认入库（防污染红线：确认才落库）----
    await openProjects(page)
    await page.evaluate(
      `(() => {
        const card = [...document.querySelectorAll('[aria-label="项目视图"] li button')].find(b => b.textContent.includes(${JSON.stringify(PROJECT)}))
        card?.click()
        return !!card
      })()`,
    )
    await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    await tabBtn(page, '运行')
    const reviewForm = await until(page, `!!document.querySelector('[aria-label="运行反馈"]')`, 30000, 500)
    expect(reviewForm, '反馈表单出现').toBeTruthy()
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="运行反馈"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '执行到位，交付清晰')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`,
    )
    await clickButton(page, '提交反馈')
    const completed = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(created.id)} }).then(r => r && r.state === 'completed' ? 'ok' : null)`,
      30000,
      500,
    )
    expect(completed, '反馈后 Completed').toBe('ok')

    await clickButton(page, '提炼经验')
    const learnCard = await until(page, `!!document.querySelector('[aria-label="经验标题"]')`, 120000, 800)
    expect(learnCard, '经验确认卡出现（模型产出可编辑）').toBeTruthy()
    await shot(page, 's10-learn-card')
    expect(await page.evaluate(`window.__TAURI_INTERNALS__.invoke('memory_list', { root: ${JSON.stringify(VAULT)}, runId: null })`), '确认前仍零落库').toEqual([])
    await clickButton(page, '确认入库')
    const learned = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(created.id)} }).then(r => r && r.state === 'learned' ? 'ok' : null)`,
      30000,
      500,
    )
    expect(learned, '确认后 Learned').toBe('ok')
    const memories = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('memory_list', { root: ${JSON.stringify(VAULT)}, runId: ${JSON.stringify(created.id)} })`)) as {
      title: string
      body_path: string
      confidence: number
    }[]
    expect(memories.length, '确认后 memories 落一行').toBe(1)
    expect(memories[0].title, '经验标题入库').toBe('增量索引先补切片再查询')
    expect(memories[0].confidence, '初始置信度 0.5').toBeCloseTo(0.5)
    expect(fs.existsSync(`${VAULT}/${memories[0].body_path}`), '经验 md 落进知识库').toBe(true)
    expect(fs.readFileSync(`${VAULT}/${memories[0].body_path}`, 'utf8'), '经验正文含模板小节').toContain('## 根因')
    const activity = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('project_list_activity', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(ids.projectId)}, limit: 100, offset: 0 })`,
    )) as { kind: string; payload: Record<string, unknown> }[]
    expect(activity.some(a => a.kind === 'run' && a.payload['event'] === 'learned'), '运行状态变更写 project_activity').toBe(true)
    await shot(page, 's10-learned')

    // ---- 新建第二任务 → 发起运行 → Context 召回该经验（断言）----
    await tabBtn(page, '看板')
    await page.evaluate(
      `(() => {
        const input = document.querySelector('[aria-label="任务标题"]')
        input.focus()
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '回归压测补全')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        return true
      })()`,
    )
    const task2 = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(VAULT)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(ts => ts.find(t => t.title === '回归压测补全'))`,
    )) as { id: string }
    expect(task2?.id, '第二任务已建').toBeTruthy()
    const run2 = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('run_create', { root: ${JSON.stringify(VAULT)}, projectId: ${JSON.stringify(ids.projectId)}, taskId: ${JSON.stringify(task2.id)}, goal: '补全回归压测覆盖增量索引' }).then(r => window.__TAURI_INTERNALS__.invoke('run_plan', { root: ${JSON.stringify(VAULT)}, id: r.id }))`,
    )) as { state: string; context_refs: { kind: string; key: string; title: string }[] }
    expect(run2.state, '第二运行同样到待确认').toBe('waiting_approval')
    const memoryRef = run2.context_refs.find(r => r.kind === 'memory')
    expect(memoryRef, '第二任务的 Context 含经验引用').toBeTruthy()
    expect(memoryRef?.key, '引用指向入库的经验 md').toBe(memories[0].body_path)
    const planCalls2 = log.filter(c => c.kind === 'plan')
    expect(planCalls2.length, '第二次 Plan 调用').toBe(2)
    expect(planCalls2[1].user.includes('增量索引先补切片再查询'), '经验标题注入了 Plan 提示词').toBe(true)
    expect(planCalls2[1].user.includes('优先沿用已验证的做法'), '经验段带沿用指引').toBe(true)
    await shot(page, 's10-recall')

    // 清理假端点（其余断言已收口）
    await sleep(200)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
