// 项目重设计回归规格（T-162 补齐批 W7ProjFinish，PRD docs/prd/2026-12-16-项目重设计.md §7）：
// AC2 源删则删（真机 ≤1s 计时）/ AC3 看板拖拽落盘（行序与标记同步盘上 md）/
// AC4 冷启动主页活跃项目卡 ≤3s + 单击直达看板 ≤1s / AC5 AI 拆解与周报未确认零写盘（Diff 闸）。
// 真机面：隔离实例 CDP 端口先探测再绑定、独立 NOVA_HOME + WEBVIEW2_USER_DATA_FOLDER，只杀本套件 pid（helpers 惯例）。
import fs from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, waitMounted, writeHomeConfig, seedAi, sleep, clickButton, attachOnFailure, shot, startMockAI } from './helpers'

const PORT = 9417
const AI_PORT = 18617
const NAME = '索引重构'
const CARD = `${NAME}.md`
/** 迭代期验证口径（CLAUDE.md 规则 4）：devUrl + 渲染源码实时编译，桌面壳 out/ 主进程不变 */
const DEV_URL = { ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420' }

/** 项目卡 md 种子（与 Rust card_markdown 同形状：frontmatter + H1 + 文档/任务/记录三节） */
const cardMd = (tasks: string[], records: string[]) =>
  [
    '---',
    'type: project',
    'status: active',
    'priority: high',
    'start: ',
    'due: ',
    'tags: []',
    'repo: ',
    '---',
    '',
    `# ${NAME}`,
    '',
    '把读取路径迁到增量索引上。',
    '',
    '## 文档',
    '',
    '## 任务',
    '',
    ...tasks,
    '',
    '## 记录',
    '',
    ...records.map(r => `- ${r}`),
    '',
  ].join('\n')

/** stage 一个含项目卡的库：projects/（缺省 projects_folder）+ 独立 home/userdata */
function stageVault(name: string, tasks: string[], records: string[]) {
  const { home, userdata, dir } = stage(name)
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/projects`, { recursive: true })
  fs.writeFileSync(`${vault}/projects/${CARD}`, cardMd(tasks, records))
  writeHomeConfig(home, vault)
  return { home, userdata, vault, cardPath: `${vault}/projects/${CARD}` }
}

/** 打开项目视图（工作模式栏贡献钮）再进卡的看板（详情默认 tab） */
async function openBoard(page: Page) {
  await waitMounted(page)
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
  expect(await until(page, `!!document.querySelector('[aria-label="项目视图"]')`), '项目视图打开').toBeTruthy()
  await page.evaluate(`[...document.querySelectorAll('[aria-label="项目视图"] button')].find(b => b.textContent.includes(${JSON.stringify(NAME)}))?.click()`)
  expect(await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`), '项目详情看板打开').toBeTruthy()
}

/** 盘上卡 md 等到满足探针（写盘是异步 invoke，轮询读盘），返回最终内容 */
async function untilDisk(cardPath: string, probe: (md: string) => boolean, ms = 8000): Promise<string> {
  for (let t = 0; t < ms; t += 100) {
    const md = fs.readFileSync(cardPath, 'utf8')
    if (probe(md)) return md
    await sleep(100)
  }
  return fs.readFileSync(cardPath, 'utf8')
}

/** 合成 HTML5 DnD（CDP 页面拖不出去；合成事件走同一 DnD 管线，s9 同款）。toSelector = 列 [data-status] 或卡 [data-task] */
async function dragTo(page: Page, from: string, toSelector: string) {
  return page.evaluate(
    `(() => {
      const card = [...document.querySelectorAll('[aria-label="看板"] [draggable="true"]')].find(c => c.getAttribute('data-task') === ${JSON.stringify(from)})
      const to = document.querySelector(${JSON.stringify(toSelector)})
      if (!card || !to) return 'missing'
      const dt = new DataTransfer()
      card.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      to.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
      to.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      return 'ok'
    })()`,
  )
}

/** 库内全部 md 路径（AC5 零落盘断言用：取消前后集合相等） */
function mdFiles(vault: string): string[] {
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(`${d}/${e.name}`) : e.name.endsWith('.md') ? [`${d}/${e.name}`] : []))
  return walk(vault)
}

test.afterAll(async () => {
  await stopAll()
})

test('AC2 源删则删：外部删卡 md ≤1s 从项目视图消失', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, cardPath } = stageVault('proj-ac2', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  const app = await launchApp(PORT, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await waitMounted(page)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="项目视图"]')`), '项目视图打开').toBeTruthy()
    expect(
      await until(page, `[...document.querySelectorAll('[aria-label="项目视图"] button')].some(b => b.textContent.includes('${NAME}'))`),
      '项目行在列表',
    ).toBeTruthy()
    // 外部删除（spec 进程直接删盘，不经应用）
    fs.unlinkSync(cardPath)
    const t0 = Date.now()
    const gone = await until(page, `![...document.querySelectorAll('[aria-label="项目视图"] button')].some(b => b.textContent.includes('${NAME}'))`, 5000, 100)
    const dt = Date.now() - t0
    expect(gone, '项目行已消失').toBeTruthy()
    console.log(`AC2-TIMING source-delete-to-gone=${dt}ms (≤1000)`)
    expect(dt, `AC2 消失时延 ${dt}ms ≤1000ms`).toBeLessThanOrEqual(1000)
    await shot(page, 'ac2-source-deleted.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('AC3 看板拖拽：状态标记与列内行序同步盘上 md', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata, cardPath } = stageVault('proj-ac3', ['- [ ] 任务甲', '- [ ] 任务乙', '- [ ] 任务丙'], ['2026-12-17 创建项目卡'])
  const app = await launchApp(PORT, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await openBoard(page)
    // ① 拖 todo → doing：盘上行尾 @doing
    expect(await dragTo(page, '任务甲', '[data-status="doing"]')).toBe('ok')
    expect((await untilDisk(cardPath, md => md.includes('- [ ] 任务甲 @doing'))).includes('- [ ] 任务甲 @doing'), '盘上 @doing').toBe(true)
    // ② 拖 doing → done：盘上 - [x]
    expect(await dragTo(page, '任务甲', '[data-status="done"]')).toBe('ok')
    expect((await untilDisk(cardPath, md => md.includes('- [x] 任务甲'))).includes('- [x] 任务甲'), '盘上 - [x]').toBe(true)
    // ③ 列内排序：乙进 done 列后拖到甲卡上（同列 beforeLine），盘上行序 乙 在 甲 前
    expect(await dragTo(page, '任务乙', '[data-status="done"]')).toBe('ok')
    await untilDisk(cardPath, md => md.includes('- [x] 任务乙'))
    expect(await dragTo(page, '任务乙', '[data-task="任务甲"]')).toBe('ok')
    const md = await untilDisk(cardPath, m => m.indexOf('- [x] 任务乙') >= 0 && m.indexOf('- [x] 任务乙') < m.indexOf('- [x] 任务甲'))
    expect(md.indexOf('- [x] 任务乙'), '列内行序：乙排在甲前').toBeLessThan(md.indexOf('- [x] 任务甲'))
    await shot(page, 'ac3-board-drag.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('AC4 三秒可达：冷启动主页活跃项目卡 ≤3s，单击直达看板 ≤1s', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const { home, userdata } = stageVault('proj-ac4', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  const t0 = Date.now()
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    // 冷启动落点 = 标签恢复（上次文档，openVault 收尾会把激活标签抢回文档页）——主页一击须等开库收尾完成。
    // 开库完成标记 = 恢复的文档标签编辑器挂载（.ProseMirror；状态栏「索引就绪」开库即显、不可作标记）。
    // 计时窗口 = 启动 + 挂载 + 开库 + 主页一击 + 卡投影，全程 ≤3s（PRD §5-1「≤2 击」：主页 + 卡）。
    // 本例不带 devUrl 走 nova:// 打包口径（vite dev 首编译开销会虚高计时）
    await waitMounted(page)
    expect(await until(page, `!!document.querySelector('.ProseMirror')`, 20000, 100), '开库收尾（恢复文档标签已挂载）').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="打开项目${NAME}"]')`, 6000, 50), '主页项目卡渲染').toBeTruthy()
    const tVisible = Date.now() - t0
    console.log(`AC4-TIMING cold-start-to-card=${tVisible}ms (≤3000)`)
    expect(tVisible, `AC4 冷启动到卡可见 ${tVisible}ms ≤3000ms`).toBeLessThanOrEqual(3000)
    expect(await page.textContent(`[aria-label="打开项目${NAME}"]`), '卡含名称与进度行').toContain('任务 0/1')
    // 后半：单击直达该项目看板 ≤1s（openProjectCard → projects 标签 → 详情默认看板）
    const t1 = Date.now()
    await page.evaluate(`document.querySelector('[aria-label="打开项目${NAME}"]').click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="项目详情"] [aria-label="看板"]')`, 5000, 50), '看板已渲染').toBeTruthy()
    const tBoard = Date.now() - t1
    console.log(`AC4-TIMING click-to-board=${tBoard}ms (≤1000)`)
    expect(tBoard, `AC4 单击到看板 ${tBoard}ms ≤1000ms`).toBeLessThanOrEqual(1000)
    await shot(page, 'ac4-home-card.png')
    await shot(page, 'ac4-board-landing.png')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})

test('AC5 Diff 闸：AI 拆解与周报未确认零写盘', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, vault, cardPath } = stageVault('proj-ac5', ['- [ ] 任务甲'], ['2026-12-17 创建项目卡'])
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })
  const { server: aiSrv } = await startMockAI(AI_PORT)
  const app = await launchApp(PORT, home, userdata, DEV_URL)
  const page = app.page
  try {
    await dismissConsent(page)
    await openBoard(page)
    const before = fs.readFileSync(cardPath, 'utf8')
    const filesBefore = mdFiles(vault)
    // 目标拆解：建议 → 勾选一条 → 预览写入进 DiffView → 取消 → 盘上零变化
    await page.evaluate(`[...document.querySelectorAll('[role="tab"]')].find(b => b.textContent.trim() === 'AI 助手')?.click()`)
    await clickButton(page, 'AI 拆解目标')
    expect(await until(page, `!!document.querySelector('input[aria-label^="建议任务"]')`), '拆解建议已返回').toBeTruthy()
    await page.evaluate(`document.querySelector('input[aria-label^="建议任务"]').click()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('预览写入'))?.click()`)
    expect(await until(page, `!!document.querySelector('[role="dialog"][aria-label="AI 拆解采纳 · ${NAME}"]')`), '拆解 DiffView 弹出').toBeTruthy()
    await sleep(300)
    await shot(page, 'ac5-breakdown-diff.png')
    await clickButton(page, '取消')
    await sleep(800)
    expect(fs.readFileSync(cardPath, 'utf8'), '取消后卡 md 逐字节不变').toBe(before)
    // 周报：产出 → DiffView → 取消 → 卡与库都零变化
    await clickButton(page, '生成本周总结')
    expect(await until(page, `!!document.querySelector('[role="dialog"][aria-label="AI 周报落盘 · ${NAME}"]')`), '周报 DiffView 弹出').toBeTruthy()
    await sleep(300)
    await shot(page, 'ac5-summary-diff.png')
    await clickButton(page, '取消')
    await sleep(800)
    expect(fs.readFileSync(cardPath, 'utf8'), '周报取消后卡 md 不变').toBe(before)
    expect(mdFiles(vault), '两轮取消后库内 md 集合不变（零落盘）').toEqual(filesBefore)
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    aiSrv.close()
    await stopAll()
  }
})
