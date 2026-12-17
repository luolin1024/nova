// T-176 会话列表智能体图标（视觉体系批切片）：AiConvRow.runtime 透出后，会话列表
//（aside[aria-label="会话列表"]）每行行首渲染 AgentIcon（按运行时 id；null 解析为默认 pi-sdk）。
// 真机：隔离 Electron 实例（独立 NOVA_HOME/userdata/CDP 端口）+ 本仓 vite dev（ELECTRON_RENDERER_URL）
// + 常驻 QA sidecar + 本地假模型。产物：verify/run-convsicon-1218/shots/；隔离 stage 收尾即删。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, startMockAI, typeInChat, chatSend, sleep, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-convsicon-1218')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14581
const AI_PORT = 18771

/** pi-sdk（内置 nova-pi）行首图标的首段 path（AgentIcon.AGENT_PATHS['pi-sdk'][0]，四芒星） */
const PI_SDK_FIRST_PATH = 'M8 2.25L9.35 6.65 13.75 8 9.35 9.35 8 13.75 6.65 9.35 2.25 8 6.65 6.65z'

let vite: ChildProcess | null = null

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

/** 会话列表行读数：行标题 + 行首 svg.nova-icon 的全部 path d（null = 无图标 = 缺陷） */
const listRows = `(() => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  if (!aside) return null
  return [...aside.querySelectorAll('div.group')].map(r => {
    const svg = r.querySelector('svg.nova-icon')
    return {
      title: r.querySelector('button')?.getAttribute('title') ?? '',
      paths: svg ? [...svg.querySelectorAll('path')].map(p => p.getAttribute('d')) : null,
    }
  })
})()`

async function openAiTab(page: Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 标签打开').toBe(true)
}

test('T-176 会话列表行首智能体图标：落库行与活动行均渲染 AgentIcon，runtime null 解析为默认 pi-sdk', async () => {
  const dir = `${RUN}/stage`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(`${dir}/home`, vault)
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '图标验证回答。' })
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 30 && !up; i++) {
    await sleep(1000)
    try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
  }
  expect(up, 'vite dev 未就绪（本仓前端）').toBe(true)
  const errors: string[] = []
  const app: App = await launchApp(await pickPort(9440), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  app.page.on('pageerror', e => errors.push(String(e)))
  fs.mkdirSync(SHOTS, { recursive: true })
  try {
    const page = app.page
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    // 页内活体读数：字符串经 page.evaluate 在浏览器里执行，/src 由 vite dev 现场供模块——静态 import 进不了这个执行面（沿 sessionbg-171 同款）
    expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载完成').toBe('ok')

    // 一轮真对话 → 轮末落库 → 列表出现落库行
    await openAiTab(page)
    await typeInChat(page, '苹果什么时候成熟')
    await chatSend(page)
    expect(await until(page, `${listRows} && (${listRows}).some(r => r.title.includes('苹果'))`, 30000, 400), '落库会话进列表').toBe(true)
    fs.writeFileSync(`${SHOTS}/ac1-saved-row.png`, await page.screenshot({ timeout: 15000 }))

    // ＋新对话 → 激活空句柄立现「新对话」活动行（T-171 语义，runtime 同源透出）
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    expect(await until(page, `${listRows} && (${listRows}).some(r => r.title === '新对话')`, 8000, 300), '活动行「新对话」立现').toBe(true)

    const rows = await page.evaluate(listRows) as { title: string; paths: string[] | null }[]
    expect(rows!.length, '两行都在（落库 + 活动）').toBe(2)
    for (const r of rows!) {
      expect(r.paths, `行「${r.title}」行首有 svg.nova-icon（智能体图标渲染）`).not.toBeNull()
      expect(r.paths!.length, `行「${r.title}」图标有 path`).toBeGreaterThan(0)
      expect(r.paths!.every(d => d && d.length > 0), `行「${r.title}」path 非空`).toBe(true)
      expect(r.paths![0], `行「${r.title}」runtime null → 默认 pi-sdk 四芒星图标`).toBe(PI_SDK_FIRST_PATH)
    }
    fs.writeFileSync(`${SHOTS}/ac2-both-rows.png`, await page.screenshot({ timeout: 15000 }))
    expect(errors, '全程零 JS 错误').toEqual([])
  } finally {
    await stopAll()
    vite?.kill()
    vite = null
    try { const { promise, resolve } = Promise.withResolvers<void>(); aiSrv.close(() => resolve()); await promise } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
