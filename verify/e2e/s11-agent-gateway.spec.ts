// 场景十一（Agent Gateway + Claude Code CLI 适配器，PRD docs/prd/2026-12-06-AgentGateway-PRD.md 验收 3/4）：
// 程序员场景串联——建项目设 repo_path → 任务 → runtime=claude → 计划确认（闸门展示仓库目录）→
// 假 claude（真 spawn，PATH 前插）流式步骤增量 → 仓库交付（artifact 登记）→ 无仓库运行被闸门拒绝。
// 第二个用例为真 CLI 冒烟（验收 1）：本机真实 claude 在测试仓库创建 hello.md，产物核对。
import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, writeAiJson, sleep, clickButton, attachOnFailure, shot, startMockAI, ROOT } from './helpers'

const PORT = 9411
const PORT_REAL = 9412
const AI_PORT = 18611
const AI_PORT_REAL = 18612
const PROJECT = '网关联调'
const TASK = '建 hello 文档'
const DOC_TITLE = '网关联调种子'
const FAKE_REPO_MARKER = 'fake claude 已完成'
const REAL_MARKER = '真机冒烟通过'
const FAKE_SCRIPT = path.resolve(ROOT, 'app/src-tauri/tests/fixtures/fake-claude.mjs')

/** 回到项目列表（顶栏贡献图标「项目」直达；已在视图原样返回） */
async function openProjects(page: import('@playwright/test').Page) {
  if (await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]')`)) return
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
  await until(page, `!!document.querySelector('[aria-label="项目视图"]')`, 15000, 300)
}

const tabBtn = (page: import('@playwright/test').Page, name: string) =>
  page.evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(name)})?.click()`)

/** 建项目（UI）+ 关联仓库（命令直发；原生文件夹对话框无法在 CDP 里驱动）+ 建任务（UI） */
async function setupProject(page: import('@playwright/test').Page, vault: string, name: string, repo: string | null, taskTitle: string) {
  // 选择器一律以 [aria-label="项目视图"] 为作用域：假链路第二趟跑在 claude 运行收尾之后，
  // 应用可能已回到知识库态（仓库交付 openDoc 收起插件视图）——全局裸选择器曾匹配到知识库态的
  // 别名元素（详情页 contentEditable <h2 aria-label="项目名称"> 同名 → setter 打在 h2 上 =
  // Illegal invocation，终验 s11 红根因）。视图不在则重开（此点击是开，不是 toggle 关）。
  await openProjects(page)
  await page.evaluate(`!!document.querySelector('[aria-label="项目详情"]') ? [...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '项目列表')?.click() : true`)
  await until(page, `!![...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '新建项目')`, 15000, 300)
  await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '新建项目')?.click()`)
  await until(page, `!!document.querySelector('[aria-label="项目视图"] input[aria-label="项目名称"]')`, 15000, 300)
  await page.evaluate(
    `(async () => {
      // 容量门④批次观察：新建输入挂载后偶发视图自收起（收起路径待诊断，HANDOFF §19）——
      // 自愈式重试：视图/输入不在就重开视图、回列表、再点新建，最多 4 轮落值。
      const attempt = () => {
        const input = document.querySelector('[aria-label="项目视图"] input[aria-label="项目名称"]')
        if (!input) throw new Error('项目名称输入未挂载')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(name)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
      const wait = ms => { const { promise, resolve } = Promise.withResolvers(); setTimeout(resolve, ms); return promise }
      const reopen = async () => {
        if (!document.querySelector('[aria-label="项目视图"]')) {
          document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()
          await wait(250)
        }
        if (!document.querySelector('[aria-label="项目视图"] input[aria-label="项目名称"]')) {
          if (document.querySelector('[aria-label="项目详情"]')) {
            [...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '项目列表')?.click()
            await wait(200)
          }
          [...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '新建项目')?.click()
          await wait(250)
        }
      }
      let last = null
      // 2026-12-13 归因批复验：4 轮在批跑慢机上不够（null-this Illegal invocation = 输入未挂载就 setter），
      // 加深到 8 轮并放慢重开节奏；attempt 先校验非空，未挂载走 reopen 而不是炸 null-this。
      for (let i = 0; i < 8; i++) {
        try {
          return attempt()
        } catch (e) {
          last = e
          await wait(400)
          await reopen()
          await wait(400)
        }
      }
      throw last
    })()`,
  )
  await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => (b.textContent ?? '').trim() === '创建')?.click()`)
  await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
  const projectId = await page.evaluate(
    `window.__TAURI_INTERNALS__.invoke('project_list', { root: ${JSON.stringify(vault)} }).then(ps => ps.find(p => p.name === ${JSON.stringify(name)}).id)`,
  )
  expect(projectId, '项目 id').toBeTruthy()
  if (repo) {
    const patched = (await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('project_patch', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(projectId)}, patch: { repo_path: ${JSON.stringify(repo)} } })`,
    )) as { repo_path: string }
    expect(patched.repo_path, '仓库已关联').toBe(repo)
    // 命令直发绕过了前端状态：点走（知识库）再点回，ProjectsView 重挂载重拉清单，详情页才带新 repo_path
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click()`)
    await sleep(600)
    await openProjects(page)
    await page.evaluate(
      `(() => {
        const card = [...document.querySelectorAll('[aria-label="项目视图"] li button')].find(b => b.textContent.includes(${JSON.stringify(name)}))
        card?.click()
        return !!card
      })()`,
    )
    await until(page, `!!document.querySelector('[aria-label="项目详情"]')`, 15000, 300)
    // 详情页展示仓库路径与「更换/解除」操作
    const shown = await until(page, `document.querySelector('[aria-label="项目详情"]').textContent.includes(${JSON.stringify(repo)}) ? 'ok' : null`, 10000, 300)
    expect(shown, '详情页展示仓库路径').toBe('ok')
  }
  await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="任务标题"]')`, 15000, 300)
  await page.evaluate(
    `(() => {
      const input = document.querySelector('[aria-label="项目详情"] [aria-label="任务标题"]')
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(taskTitle)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })()`,
  )
  const taskId = await until(
    page,
    `window.__TAURI_INTERNALS__.invoke('task_list', { root: ${JSON.stringify(vault)}, projectId: null, status: null, dueFrom: null, dueTo: null }).then(ts => ts.find(t => t.title === ${JSON.stringify(taskTitle)})?.id ?? null)`,
    15000,
    300,
  )
  expect(taskId, '任务已建').toBeTruthy()
  return { projectId, taskId: taskId as string }
}

/** 发起 claude 运行 + 生成计划（命令直发，Plan 打假端点），返回 RunView */
async function startClaudeRun(page: import('@playwright/test').Page, vault: string, projectId: string, taskId: string, goal: string) {
  const created = (await page.evaluate(
    `window.__TAURI_INTERNALS__.invoke('run_create', { root: ${JSON.stringify(vault)}, projectId: ${JSON.stringify(projectId)}, taskId: ${JSON.stringify(taskId)}, goal: ${JSON.stringify(goal)}, runtime: 'claude' })`,
  )) as { id: string; runtime: string; state: string }
  expect(created.runtime, 'runtime=claude 落库').toBe('claude')
  expect(created.state, '发起即 Created').toBe('created')
  const planned = (await page.evaluate(
    `window.__TAURI_INTERNALS__.invoke('run_plan', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(created.id)} })`,
  )) as { state: string }
  expect(planned.state, '计划停在待确认闸门').toBe('waiting_approval')
  return created.id
}

async function finishClaudeFlow(page: import('@playwright/test').Page, vault: string, runId: string, repo: string, tag: string, fileInRepo: string, expectContent: string | null) {
  // UI：运行分区出现计划卡 + 仓库目录提示 → 确认并执行（Rust spawn，前端轮询步骤）
  await tabBtn(page, '运行')
  const planCard = await until(page, `(() => { const p = document.querySelector('[aria-label="运行"]'); return p && p.textContent.includes('执行计划') && p.textContent.includes(${JSON.stringify(repo)}) ? 'ok' : null })()`, 30000, 500)
  expect(planCard, '批准页展示「将在仓库目录执行」').toBe('ok')
  await shot(page, `s11-plan-${tag}`)
  await clickButton(page, '确认并执行')

  // 执行 → 交付 → waiting_review；期间步骤增量落库（真 CLI 可达数分钟，上限放宽）
  const done = await until(
    page,
    `window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(runId)} }).then(r => r && r.state === 'waiting_review' ? 'ok' : null)`,
    300000,
    1500,
  )
  expect(done, 'claude 运行走完执行与交付（waiting_review）').toBe('ok')
  const run = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(runId)} })`)) as {
    steps: { kind: string; label: string; detail: string }[]
    artifact_paths: string[]
    output_text: string
    runtime: string
  }
  expect(run.runtime, 'runtime 保持 claude').toBe('claude')
  expect(run.steps.some(s => s.kind === 'tool' && s.label === 'Write'), 'stream-json 的 tool_use 变成了步骤').toBe(true)
  expect(run.steps.some(s => s.kind === 'note' && s.detail.includes(repo)), '执行开始步骤带仓库路径').toBe(true)
  expect(run.output_text.trim().length, '产出文本回写非空').toBeGreaterThan(0)
  // 仓库文件真实存在并登记为 artifact（绝对路径）；另有产出 md 落知识库
  expect(fs.existsSync(fileInRepo), '仓库内目标文件真实存在').toBe(true)
  if (expectContent !== null) {
    expect(fs.readFileSync(fileInRepo, 'utf8').includes(expectContent), '仓库文件内容核对').toBe(true)
  }
  // 产物路径分隔符可能混用（claude 的 file_path 直接取自子进程 cwd），比较前归一
  const normWin = (p: string) => p.toLowerCase().replace(/\//g, '\\').replace(/^\\\\\?\\/, '')
  expect(run.artifact_paths.some(p => normWin(p) === normWin(fs.realpathSync.native(fileInRepo))), '仓库文件登记 artifact').toBe(true)
  const vaultArt = run.artifact_paths.find(p => !/^[a-zA-Z]:[\\/]/.test(p))
  expect(vaultArt, '产出 md 落知识库').toBeTruthy()
  expect(fs.existsSync(`${vault}/${vaultArt}`), '产出 md 真实落盘').toBe(true)
  await shot(page, `s11-delivered-${tag}`)

  // 反馈 → completed（PRD 验收 1：走完 planning→…→completed）
  await clickButton(page, '提交反馈')
  const completed = await until(
    page,
    `window.__TAURI_INTERNALS__.invoke('run_get', { root: ${JSON.stringify(vault)}, id: ${JSON.stringify(runId)} }).then(r => r && r.state === 'completed' ? 'ok' : null)`,
    30000,
    500,
  )
  expect(completed, '反馈后 completed（八态走通）').toBe('ok')
}

test('假 claude 全链路：repo 关联→runtime=claude→流式步骤→仓库交付；无仓库运行被闸门拒绝', async ({}, testInfo) => {
  test.setTimeout(600_000)
  // stage 名 s11c：2026-12-10 终验轮一次中途强杀在旧 `s11/` 阶段目录上留了不可清的句柄锁
  //（index.db 持有者进程已死、句柄仍在，rm/改名均 EPERM），换名绕开（旧目录待重启后清）
  const { home, userdata, dir } = stage('s11c')
  const VAULT = `${dir}/vault`
  const REPO = `${dir}/repo`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.mkdirSync(REPO, { recursive: true })
  // 种子笔记（沿 s10：编辑器要有一篇打开的文档，ProseMirror 才挂载）
  fs.writeFileSync(`${VAULT}/pages/${DOC_TITLE}.md`, `# ${DOC_TITLE}\n\n网关联调的种子笔记。\n`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })
  // 假 claude：PATH 前插的 claude.cmd 替身（转调测试夹具脚本；网关按 claude/claude.cmd 解析，必须同名字拦截）
  const bin = `${dir}/bin`
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(bin + '/claude.cmd', `@echo off\r\nnode "${FAKE_SCRIPT}" %*\r\n`)

  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '## 执行完成\n\n假端点回答。' })
  const app = await launchApp(PORT, home, userdata, { PATH: `${bin};${process.env.PATH}` })
  const page = app.page

  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    const { projectId, taskId } = await setupProject(page, VAULT, PROJECT, REPO, TASK)
    const runId = await startClaudeRun(page, VAULT, projectId, taskId, `在仓库目录创建 hello.md，写入一行：${FAKE_REPO_MARKER}`)
    await finishClaudeFlow(page, VAULT, runId, REPO, 'fake', `${REPO}/hello.md`, '来自 Nova 的 Claude 运行时。')

    // 无仓库项目的 claude 运行：确认闸门拒绝（PRD §3 文案），停在 waiting_approval
    const { projectId: pid2, taskId: tid2 } = await setupProject(page, VAULT, '无仓库项目', null, '空跑任务')
    const run2 = (await page.evaluate(
      `(() => {
        const root = ${JSON.stringify(VAULT)}
        return window.__TAURI_INTERNALS__.invoke('run_create', { root, projectId: ${JSON.stringify(pid2)}, taskId: ${JSON.stringify(tid2)}, goal: '试着跑一下', runtime: 'claude' })
          .then(r => window.__TAURI_INTERNALS__.invoke('run_plan', { root, id: r.id }).then(() => window.__TAURI_INTERNALS__.invoke('run_approve_plan', { root, id: r.id, editedPlan: null })))
          .catch(e => String(e))
      })()`,
    )) as string
    expect(String(run2), '未关联仓库被拒').toContain('该项目未关联代码仓库，无法使用 Claude 运行时')

    // 未知 runtime 被 PRD 文案拒绝
    const bad = await page.evaluate(
      `window.__TAURI_INTERNALS__.invoke('run_create', { root: ${JSON.stringify(VAULT)}, projectId: ${JSON.stringify(pid2)}, taskId: ${JSON.stringify(tid2)}, goal: 'x', runtime: 'codex' }).catch(e => String(e))`,
    )
    expect(String(bad), '未知运行时被拒').toContain('未知运行时：codex（仅支持 pi / claude）')
    await sleep(200)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})

test('真 CLI 冒烟：本机 claude 在测试仓库创建 hello.md，走完八态到 waiting_review 且产物核对（PRD 验收 1）', async ({}, testInfo) => {
  // 真 CLI 用例：本机无 claude 时跳过（fake 用例仍是硬验收）
  test.skip(!fs.existsSync('C:/nvm4w/nodejs/claude.cmd') && !fs.existsSync(`${process.env.USERPROFILE ?? ''}/.local/bin/claude.exe`), '本机无 claude CLI')
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s11rc')
  const VAULT = `${dir}/vault`
  const REPO = `${dir}/repo`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.mkdirSync(REPO, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/冒烟种子.md`, `# 冒烟种子\n\n真 CLI 冒烟的种子笔记。\n`)
  writeHomeConfig(home, VAULT)
  writeAiJson(home, { base_url: `http://127.0.0.1:${AI_PORT_REAL}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false })

  const { server: aiSrv } = await startMockAI(AI_PORT_REAL, { chatAnswer: '## 执行完成\n\n假端点回答。' })
  const app = await launchApp(PORT_REAL, home, userdata)
  const page = app.page

  try {
    const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    expect(opened, '库已打开').toBeTruthy()
    await dismissConsent(page)

    const { projectId, taskId } = await setupProject(page, VAULT, '真机冒烟', REPO, '真 claude 建文档')
    const runId = await startClaudeRun(page, VAULT, projectId, taskId, `在仓库目录创建 real-hello.md，内容只写一行文字：${REAL_MARKER}`)
    await finishClaudeFlow(page, VAULT, runId, REPO, 'real', `${REPO}/real-hello.md`, REAL_MARKER)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
    aiSrv.close()
  }
})
