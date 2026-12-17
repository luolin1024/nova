// UIUX 独立检查（UiuxT176，2026-12-18）：视觉体系批真机走查——逐面截图 + 交互反馈抽检。
// 隔离：vite 14586 / mock AI 18776 / CDP 9466+。产物：verify/run-uiux-t176-1218/shots/。
// 审查专用探针，批次收官归档 verify/archive/。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, startMockAI, typeInChat, chatSend, clickButton, sleep, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-uiux-t176-1218')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14586
const AI_PORT = 18776

let vite: ChildProcess | null = null

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

const shot = async (page: Page, name: string) => {
  fs.mkdirSync(SHOTS, { recursive: true })
  await sleep(350)
  fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
}

const modeBtn = (label: string) => `document.querySelector('nav[aria-label="工作模式"] button[aria-label="${label}"]')?.click()`
const savedRow = `(() => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  if (!aside) return null
  return [...aside.querySelectorAll('div.group')].map(r => r.querySelector('button')?.getAttribute('title') ?? '')
})()`

test('UIUX 走查：逐面截图 + 反馈抽检', async () => {
  test.setTimeout(900000)
  const dir = `${RUN}/stage`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/走查靶.md`, '# 走查靶\n\n对齐与间距样例段落。\n')
  writeHomeConfig(`${dir}/home`, vault)
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '走查回答，用于流式与运行中状态截图。' })
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 30 && !up; i++) {
    await sleep(1000)
    try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
  }
  expect(up, 'vite dev 未就绪').toBe(true)
  const errors: string[] = []
  const app: App = await launchApp(await pickPort(9466), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  app.page.on('pageerror', e => errors.push(String(e)))
  try {
    const page = app.page
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载').toBe('ok')

    // 1 主页
    await page.evaluate(modeBtn('主页'))
    await shot(page, '01-home')

    // 2 AI 会话：一轮真对话 → 落库行（行首智能体图标）
    await page.evaluate(modeBtn('AI助手'))
    expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 模式开').toBeTruthy()
    await typeInChat(page, '走查问题一')
    await chatSend(page)
    await shot(page, '02b-ai-streaming')
    expect(await until(page, `${savedRow} && (${savedRow}).some(t => t.includes('走查问题一'))`, 30000, 400), '落库行').toBeTruthy()
    await shot(page, '02-ai-list-panel')

    // 3 新对话活动行 + 行 hover 抽检
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    expect(await until(page, `${savedRow} && (${savedRow}).some(t => t === '新对话')`, 8000, 300), '活动行').toBeTruthy()
    await page.evaluate(`(() => { const r = [...document.querySelectorAll('aside[aria-label="会话列表"] div.group')].find(a => a.offsetParent !== null); r?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })()`)
    await shot(page, '03-ai-active-row-hover')

    // 4 坞 + 历史对话下拉（坞入口 = 知识库模式下 Ctrl+J）
    await page.evaluate(modeBtn('知识库'))
    await page.keyboard.press('Control+j')
    expect(await until(page, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return !!d && d.offsetParent !== null })()`, 8000, 300), '坞开').toBeTruthy()
    await shot(page, '04-dock')
    await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"] button[aria-label="历史对话"]')?.click()`)
    await shot(page, '05-dock-history')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+j')

    // 5 设置六页签
    await page.evaluate(modeBtn('设置（Ctrl+,）'))
    expect(await until(page, `(() => { const d = document.querySelector('[role="dialog"][aria-modal="true"]'); return !!d && d.getClientRects().length > 0 })()`, 8000, 300), '设置开').toBeTruthy()
    for (const g of ['账号', '智能体', '外观', '编辑器', '插件', '关于']) {
      await clickButton(page, g, `document.querySelector('[role="dialog"][aria-modal="true"]')`)
      await shot(page, `0x-settings-${g}`)
    }
    await page.keyboard.press('Escape')

    // 6 命令面板
    await page.keyboard.press('Control+Shift+P')
    expect(await until(page, `(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !!i && i.offsetParent !== null })()`, 6000, 200), '面板开').toBeTruthy()
    await shot(page, '12-command-palette')
    await page.keyboard.press('Escape')

    // 7-10 任务清单 / 自动化 / 项目 / 消息通道
    await page.evaluate(modeBtn('任务清单'))
    await shot(page, '13-todos')
    await page.evaluate(modeBtn('自动化'))
    await shot(page, '14-automation')
    await page.evaluate(modeBtn('项目'))
    await shot(page, '15-projects')
    await page.evaluate(modeBtn('消息通道'))
    await shot(page, '16-messaging')

    expect(errors, '全程零 JS 错误').toEqual([])
  } finally {
    await stopAll()
    vite?.kill()
    vite = null
    try { const { promise, resolve } = Promise.withResolvers<void>(); aiSrv.close(() => resolve()); await promise } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
