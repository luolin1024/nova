// T-182 研究任务卡跨会话泄漏复现探针：会话 A 发起研究（坏拆解 → 快速失败）→
// 断言卡在 A；＋新对话 B → 断言卡【不在】B（修复前=全局清单直染，即用户截图的「串」）；
// 切回 A → 卡回；落库收编：A 发普通消息落库 → 句柄任务改绑会话 → 卡仍在 A、不在 B。
// 真机：隔离 Electron + vite dev + 本地假模型（聊天面用；研究失败本身不需要模型）。
// 注意：研究模式下发送按钮文案 = 「开始研究」（非「发送」）。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { chromium, expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, killPid, until, dismissConsent, writeHomeConfig, seedAi, startMockAI, typeInChat, sleep, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-research-182')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14584
const AI_PORT = 18774

let vite: ChildProcess | null = null
let packagedChild: ChildProcess | null = null

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

/** 会话流里的研究卡读数：数量 + 是否失败态（作用域断言的唯一事实源） */
const researchCards = `(() => {
  const flow = document.querySelector('[aria-label="会话流"]')
  const cards = flow ? [...flow.querySelectorAll('[aria-label^="研究任务："]')].filter(c => c.offsetParent !== null) : []
  return { count: cards.length, failed: cards.filter(c => (c.textContent ?? '').includes('研究 · 失败')).length, first: (cards[0]?.textContent ?? '').slice(0, 40) }
})()`

/** 研究模式发送（按钮文案随模式：开始研究 / 发送） */
async function send(page: Page) {
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent !== null && ['开始研究', '发送'].includes((x.textContent ?? '').trim())); if (b && !b.disabled) b.click(); return !!b })()`)
}

/** 列表可见行标题（找研究行的行 title 用） */
const rowTitles = `(() => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  return aside ? [...aside.querySelectorAll('div.group')].map(r => ({ t: r.querySelector('button')?.getAttribute('title') ?? '', a: r.className.includes('bg-accent-soft') })) : null
})()`

async function launchPackaged(port: number, home: string, userdata: string): Promise<App> {
  const log = fs.openSync(`${RUN}/packaged-stderr.log`, 'a')
  const child = spawn('D:/navo-target-qa/dist/win-unpacked/Nova.exe', [`--remote-debugging-port=${port}`, `--user-data-dir=${userdata}`], {
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, NOVA_HOME: home },
  })
  packagedChild = child
  for (let i = 0; i < 120; i++) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      const ctx = browser.contexts()[0]
      const page = ctx.pages()[0] ?? (await ctx.newPage())
      return { child, browser, page, port, home }
    } catch {}
    await sleep(1000)
  }
  killPid(child.pid)
  throw new Error(`打包产物 CDP ${port} 120s 未就绪`)
}

async function openAiTab(page: Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 标签打开').toBe(true)
}

async function runScenario(mode: 'dev' | 'packaged'): Promise<void> {
  const dir = `${RUN}/stage-${mode}`
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* EDR 锁绕行 */ }
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(`${dir}/home`, vault)
  // 聊天面用假模型（落库收编段要发普通消息）；研究失败不需要模型——坏拆解/未配置都会快速进 failed
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: ['普通回答。'] })
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  if (mode === 'dev') {
    vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
    let up = false
    for (let i = 0; i < 30 && !up; i++) {
      await sleep(1000)
      try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
    }
    expect(up, 'vite dev 未就绪').toBe(true)
  }
  const errors: string[] = []
  let page: Page | null = null
  const app: App = mode === 'dev'
    ? await launchApp(await pickPort(9460), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
    : await launchPackaged(await pickPort(9470), `${dir}/home`, `${dir}/userdata`)
  page = app.page
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', msg => { if (msg.type() === 'error') errors.push('[console] ' + msg.text().slice(0, 300)) })
  fs.mkdirSync(SHOTS, { recursive: true })
  try {
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    if (mode === 'dev') {
      expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载完成').toBe('ok')
    } else {
      expect(await until(page, `(() => { const t = [...document.querySelectorAll('[role="tab"]')].find(x => (x.textContent ?? '').includes('索引原理') && x.offsetParent !== null); return t ? 'ok' : null })()`, 30000, 300), '库装载完成（DOM 门）').toBe('ok')
    }
    await openAiTab(page); console.log('[probe] step:tab')

    // 确定性失败面（T-182 探针专用）：engines=tavily 无 Key → 拆解后检索段 key_missing 即败，免真实网络
    // dev=模块导入；packaged=window.nova 原始桥（bundled 无 /src）
    await page.evaluate(`(async () => { if (window.nova?.invoke) return window.nova.invoke('research_set_config', { patch: { engines: ['tavily'] } }); const mod = await import('/src/lib/backend.ts'); const b = mod.backend ?? mod; await b.researchSetConfig({ engines: ['tavily'] }) })()`).then(() => console.log('[probe] step:setcfg')).catch(e => console.log('[probe] setConfig err:', String(e).slice(0, 120)))
    // 会话 A（未落库句柄）：研究开关 ON → 发送即 spawn（坏拆解 → 快速 failed）
    await page.evaluate(`(() => { const sw = [...document.querySelectorAll('button[role="switch"]')].find(b => b.offsetParent !== null); sw?.click() })()`)
    expect(await until(page, `(() => { const sw = [...document.querySelectorAll('button[role="switch"]')].find(b => b.offsetParent !== null); return sw?.getAttribute('aria-checked') === 'true' ? 'ok' : null })()`, 8000, 300), '研究开关点亮').toBe('ok'); console.log('[probe] step:toggle')
    await typeInChat(page, 'WorkBuddy 付费技能市场分析')
    await send(page); console.log('[probe] step:send')
    const appeared = await until(page, `(() => { const c = ${researchCards}; return c.count >= 1 ? 'ok' : null })()`, 20000, 400)
    expect(appeared, 'A：研究卡出现').toBe('ok')
    expect(await until(page, `(() => { const c = ${researchCards}; return c.failed >= 1 ? 'ok' : null })()`, 90000, 500), 'A：研究卡进入失败态').toBe('ok')

    // ★ 泄漏断言（修复前=1 即用户截图的串）：＋新对话 B → 卡必须不在
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    expect(await until(page, `(() => { const c = ${researchCards}; return c.count === 0 ? 'ok' : null })()`, 8000, 400), 'B：新对话无研究卡（隔离）').toBe('ok')
    fs.writeFileSync(`${SHOTS}/b-clean-${mode}.png`, await page.screenshot({ timeout: 15000 }))

    // 切回 A → 卡回
    await page.evaluate(`(() => { const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null); const row = aside ? [...aside.querySelectorAll('div.group')].find(r => (r.querySelector('button')?.getAttribute('title') ?? '').includes('WorkBuddy')) : null; row?.querySelector('button')?.click() })()`)
    expect(await until(page, `(() => { const c = ${researchCards}; return c.count >= 1 ? 'ok' : null })()`, 10000, 400), '切回 A：卡回').toBe('ok')

    // 落库收编路径：关研究开关 → 发普通消息落库 → 句柄任务改绑会话（adoptResearch）
    await page.evaluate(`(() => { const sw = [...document.querySelectorAll('button[role="switch"]')].find(b => b.offsetParent !== null); if (sw?.getAttribute('aria-checked') === 'true') sw.click() })()`)
    await typeInChat(page, '普通消息落库用')
    await send(page)
    expect(await until(page, `(() => { const a = [...document.querySelectorAll('aside[aria-label="会话列表"] div.group')].find(r => (r.querySelector('button')?.getAttribute('title') ?? '').includes('普通消息')); return !!a })()`, 30000, 400), 'A 落库进列表').toBe(true)
    // 收编后：库级清单里该任务 conversation_id 已绑新会话（backend 真值，绕过 UI 缓存）
    // 收编真值：库级清单（root=探针自建的 vault 路径，打包面经原始桥）
    const bound = await page.evaluate(`(async () => { const root = ${JSON.stringify(vault)}; if (window.nova?.invoke) { const r = await window.nova.invoke('research_list', { root }); return (r ?? []).map(t => ({ q: String(t.question).slice(0, 10), cid: t.conversation_id, sk: t.session_key })) } const m = await import('/src/lib/store.ts'); const mod = await import('/src/lib/backend.ts'); const b = mod.backend ?? mod; const all = await b.researchList(root); return all.map(t => ({ q: t.question.slice(0, 10), cid: t.conversation_id, sk: t.session_key })) })()`)
    fs.writeFileSync(`${SHOTS}/after-adopt-${mode}.json`, JSON.stringify(bound, null, 1))
    const task = (bound as { q: string; cid: number | null; sk: string }[]).find(t => t.q.includes('WorkBuddy'))
    expect(task, '收编真值缺 WorkBuddy 行（旧 sidecar/命令缺失会走到这）').toBeDefined()
    expect(typeof task.cid, '收编后 conversation_id 必须是数字（undefined=新命令没响应=假绿）').toBe('number')
    expect(task.sk, '收编后 session_key 必须清空').toBe('')
    expect(await until(page, `(() => { const c = ${researchCards}; return c.count >= 1 ? 'ok' : null })()`, 10000, 400), '收编后 A：卡仍在').toBe('ok')
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    expect(await until(page, `(() => { const c = ${researchCards}; return c.count === 0 ? 'ok' : null })()`, 8000, 400), 'B：收编后仍隔离').toBe('ok')
    fs.writeFileSync(`${SHOTS}/b-clean-after-adopt-${mode}.png`, await page.screenshot({ timeout: 15000 }))

    expect(errors, `零 JS 错：${errors.join(' | ').slice(0, 400)}`).toEqual([])
  } catch (e) {
    if (page) fs.writeFileSync(`${SHOTS}/fail-${mode}.png`, await page.screenshot({ timeout: 15000 }).catch(() => ''))
    throw e
  } finally {
    await stopAll()
    if (packagedChild) { killPid(packagedChild.pid); packagedChild = null }
    vite?.kill()
    vite = null
    try { aiSrv?.close() } catch {}
  }
}

test('T-182 研究卡跨会话泄漏（dev 面）：会话归属 + 句柄收编 + 隔离断言', async () => { await runScenario('dev') })
test('T-182 研究卡跨会话泄漏（打包产物面）：同场景跑 bundled 渲染层', async () => { await runScenario('packaged') })
