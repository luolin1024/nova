// 场景十二（Automation MVP，PRD docs/prd/2026-12-07-Automation-MVP-PRD.md 验收 E2E s12）三链路：
// A 手动运行「AI 总结→建任务」全链路（假 AI 端点），断言 runs 节点日志与 tasks 新行；
// B 真实路径伪造 research.completed 事件入库（研究落盘）→ 工作流自动运行 → tasks 新行，
//   同一事件重放不双跑（精确的 replay 去重断言在 Rust 验收 2 单测，这里断言黑盒行为）；
// C 审批节点挂起 → 批准 → 完成；驳回无分支 → cancelled（PRD §4 文案上屏）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, attachOnFailure, startMockAI } from './helpers'

const PORT = 9413
const AI_PORT = 18613
const WF_A = '总结建任务'
const WF_B = '事件建任务'
const WF_C = '审批建任务'
const TASK_A = 'AI 总结任务'
const TASK_B = '事件任务'
const TASK_C = '审批任务'
const REJECT_TEXT = '该工作流在审批节点被驳回且无驳回分支，已取消运行。'

const invoke = (page: import('@playwright/test').Page, expr: string) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)

/** 打开自动化视图（工作模式重构：顶栏「定时任务」模式，同一视图组件） */
async function openAutomation(page: import('@playwright/test').Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="定时任务"]')?.click()`)
  const ok = await until(page, `!!document.querySelector('[aria-label="自动化视图"]')`, 15000, 300)
  expect(ok, '定时任务模式打开（automation 视图等价迁移）').toBeTruthy()
}

/** 在工作流列表里按名称点「运行」 */
async function runWorkflow(page: import('@playwright/test').Page, name: string) {
  const clicked = await page.evaluate(
    `(() => {
      const row = [...document.querySelectorAll('[aria-label="工作流列表"] li')].find(li => li.textContent.includes(${JSON.stringify(name)}))
      if (!row) return false
      const btn = [...row.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '运行')
      btn?.click()
      return !!btn
    })()`,
  )
  expect(clicked, `点「运行」：${name}`).toBe(true)
}

test('automation 三链路：手动全链路 / 事件触发自动运行+重放不双跑 / 审批挂起批准与驳回', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s12')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/种子.md`, '# 种子\n\n自动化联调的种子笔记。\n')
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '## 总结\n\n要点已归纳，结论见正文。' })
  const app = await launchApp(PORT, home, userdata)
  const page = app.page

  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    // ---- 三个工作流（命令直发建，沿 s11 repo_path 直发先例；定义校验在 Rust） ----
    const wfA = (await invoke(
      page,
      `['workflow_create', { root: ${JSON.stringify(VAULT)}, name: ${JSON.stringify(WF_A)}, definition: {
        trigger: { type: 'manual' },
        nodes: [
          { id: 'n1', type: 'manual_trigger', next: 'n2' },
          { id: 'n2', type: 'ai_analysis', params: { prompt: '总结一下种子笔记' }, next: 'n3' },
          { id: 'n3', type: 'create_task', params: { title: ${JSON.stringify(TASK_A)} } },
        ],
      } }]`,
    )) as { id: string }
    const wfB = (await invoke(
      page,
      `['workflow_create', { root: ${JSON.stringify(VAULT)}, name: ${JSON.stringify(WF_B)}, definition: {
        trigger: { type: 'event', event_type: 'research.completed' },
        nodes: [
          { id: 'n1', type: 'event_trigger', next: 'n2' },
          { id: 'n2', type: 'create_task', params: { title: ${JSON.stringify(TASK_B)} } },
        ],
      } }]`,
    )) as { id: string }
    const wfC = (await invoke(
      page,
      `['workflow_create', { root: ${JSON.stringify(VAULT)}, name: ${JSON.stringify(WF_C)}, definition: {
        trigger: { type: 'manual' },
        nodes: [
          { id: 'n1', type: 'manual_trigger', next: 'n2' },
          { id: 'n2', type: 'human_approval', params: { prompt: '确认后建任务' }, next: 'n3' },
          { id: 'n3', type: 'create_task', params: { title: ${JSON.stringify(TASK_C)} } },
        ],
      } }]`,
    )) as { id: string }
    expect(wfA.id && wfB.id && wfC.id, '三个工作流已建').toBeTruthy()

    await openAutomation(page)
    const listRows = await until(page, `document.querySelectorAll('[aria-label="工作流列表"] li').length === 3 ? 'ok' : null`, 15000, 300)
    expect(listRows, '列表列出三个工作流').toBe('ok')

    // ---- 链路 A：手动运行（假 AI 端点走 ai_analysis）→ completed + 节点日志 + 任务新行 ----
    await runWorkflow(page, WF_A)
    const runA = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('workflow_runs', { root: ${JSON.stringify(VAULT)} }).then(rs => rs.find(r => r.workflow_id === ${JSON.stringify(wfA.id)} && r.state === 'completed')?.id ?? null)`,
      60000,
      500,
    )
    expect(runA, '链路 A 运行完成').toBeTruthy()
    const logsA = (await invoke(page, `['workflow_node_logs', { root: ${JSON.stringify(VAULT)}, runId: ${JSON.stringify(runA)} }]`)) as {
      node_id: string
      state: string
      output: Record<string, unknown>
    }[]
    expect(logsA.map(l => l.node_id), '三节点日志齐全').toEqual(['n1', 'n2', 'n3'])
    expect(logsA.every(l => l.state === 'succeeded'), '节点日志全部成功').toBe(true)
    expect(String(logsA[1]!.output.text), 'AI 节点吃到假端点回答').toContain('要点已归纳')
    const taskA = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(VAULT)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(ts => ts.some(t => t.title === ${JSON.stringify(TASK_A)}) ? 'ok' : null)`,
      15000,
      300,
    )
    expect(taskA, '链路 A 建了任务').toBe('ok')

    // ---- 链路 B：真实路径伪造 research.completed（研究落盘）→ 自动运行 → 任务新行 ----
    const research = (await invoke(
      page,
      `['research_create', { root: ${JSON.stringify(VAULT)}, question: '自动化事件链路', provider: 'duckduckgo' }]`,
    )) as { id: string }
    expect(research.id, '研究任务已建').toBeTruthy()
    await invoke(page, `['research_patch', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(research.id)}, taskPatch: { state: 'running' } }]`)
    await invoke(page, `['research_patch', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(research.id)}, taskPatch: { state: 'waiting_confirmation' } }]`)
    const report = (await invoke(
      page,
      `['research_save_report', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(research.id)}, content: '# 自动化事件链路\\n\\n报告正文。' }]`,
    )) as string
    expect(report, '报告落盘（发射 research.completed）').toContain('pages/')
    const runB = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('workflow_runs', { root: ${JSON.stringify(VAULT)} }).then(rs => rs.find(r => r.workflow_id === ${JSON.stringify(wfB.id)} && r.trigger_kind === 'event' && r.state === 'completed')?.id ?? null)`,
      60000,
      500,
    )
    expect(runB, '事件触发的工作流自动跑完').toBeTruthy()
    const taskB = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(VAULT)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(ts => ts.filter(t => t.title === ${JSON.stringify(TASK_B)}).length === 1 ? 'ok' : null)`,
      15000,
      300,
    )
    expect(taskB, '链路 B 建了任务（且只有一条）').toBe('ok')
    const runsB1 = (await invoke(page, `['workflow_runs', { root: ${JSON.stringify(VAULT)} }]`)) as { workflow_id: string; state: string }[]
    expect(runsB1.filter(r => r.workflow_id === wfB.id).length, '重放前该工作流恰一条运行').toBe(1)

    // 同一事件重放不双跑：落盘命令拒绝（任务已 completed，无新事件），工作流运行数不变
    const replay = await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('research_save_report', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(research.id)}, content: '重放' }).then(() => 'ok').catch(e => String(e))`,
    )
    expect(String(replay), '重复落盘被拒').toContain('不能落盘')
    await sleep(1500)
    const runsB2 = (await invoke(page, `['workflow_runs', { root: ${JSON.stringify(VAULT)} }]`)) as { workflow_id: string }[]
    expect(runsB2.filter(r => r.workflow_id === wfB.id).length, '重放后运行数不变（不双跑）').toBe(1)

    // ---- 链路 C：审批挂起 → 批准 → 完成；驳回无分支 → cancelled + 文案 ----
    await runWorkflow(page, WF_C)
    const pending = await until(page, `!!document.querySelector('[aria-label="待审批"]')`, 30000, 400)
    expect(pending, '审批挂起后「待审批」分区出现').toBeTruthy()
    const stateShown = await until(
      page,
      `document.querySelector('[aria-label="待审批"]').textContent.includes('待审批') && document.querySelector('[aria-label="待审批"]').textContent.includes(${JSON.stringify(WF_C)}) ? 'ok' : null`,
      15000,
      300,
    )
    expect(stateShown, '待审批分区展示挂起的工作流').toBe('ok')
    const runC = (await invoke(page, `['workflow_runs', { root: ${JSON.stringify(VAULT)} }]`))
      .find(r => r.workflow_id === wfC.id) as { id: string; state: string; current_node: string }
    expect(runC.state, '运行停在 waiting_approval').toBe('waiting_approval')
    expect(runC.current_node, 'current_node = 审批节点').toBe('n2')

    await page.evaluate(
      `(() => {
        const btn = [...document.querySelectorAll('[aria-label="待审批"] button')].find(b => (b.textContent ?? '').trim() === '批准')
        btn?.click()
        return !!btn
      })()`,
    )
    const approved = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('workflow_runs', { root: ${JSON.stringify(VAULT)} }).then(rs => rs.find(r => r.id === ${JSON.stringify(runC.id)})?.state === 'completed' ? 'ok' : null)`,
      60000,
      500,
    )
    expect(approved, '批准后运行完成').toBe('ok')
    const taskC = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(VAULT)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(ts => ts.some(t => t.title === ${JSON.stringify(TASK_C)}) ? 'ok' : null)`,
      15000,
      300,
    )
    expect(taskC, '批准分支建了任务').toBe('ok')

    // 驳回（无驳回分支 → cancelled，PRD §4 文案上屏）
    await runWorkflow(page, WF_C)
    await until(page, `!!document.querySelector('[aria-label="待审批"]')`, 30000, 400)
    await page.evaluate(
      `(() => {
        const btn = [...document.querySelectorAll('[aria-label="待审批"] button')].find(b => (b.textContent ?? '').trim() === '驳回')
        btn?.click()
        return !!btn
      })()`,
    )
    const rejected = await until(
      page,
      `window.__TAURI_INTERNALS__.invoke('workflow_runs', { root: ${JSON.stringify(VAULT)} }).then(rs => rs.find(r => r.workflow_id === ${JSON.stringify(wfC.id)} && r.state === 'cancelled') ? 'ok' : null)`,
      30000,
      400,
    )
    expect(rejected, '驳回且无分支 → cancelled').toBe('ok')
    const textShown = await until(page, `document.querySelector('[aria-label="执行历史"]').textContent.includes(${JSON.stringify(REJECT_TEXT)}) ? 'ok' : null`, 15000, 300)
    expect(textShown, 'PRD §4 驳回文案上屏').toBe('ok')
    await sleep(200)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
