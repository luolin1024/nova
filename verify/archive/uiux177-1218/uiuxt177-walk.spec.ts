// UIUX 独立检查（UiuxCheck177，2026-12-18）：T-177 P2 批真机走查。
// 面：①checkbox 墨色（设置-智能体/插件、消息归档开关）②会话活动行 bg-accent-soft-2
// ③自动化/项目空态居中引导卡④PluginSettings/ResearchCard/FilePreview 按钮入 nova-btn
// ⑤全程零 JS 错。产物：verify/run-uiux177-1218/shots/。批次收官归档 verify/archive/。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
const soft = expect.soft
import {
  launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, startMockAI, startSearchMock,
  typeInChat, chatSend, sleep, ROOT, type App,
} from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-uiux177-1218')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14596
const AI_PORT = 18796
const SEARCH_PORT = 18896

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
const settingsOpen = `(() => { const d = document.querySelector('[role="dialog"][aria-modal="true"]'); return !!d && d.getClientRects().length > 0 })()`

/** 原语层存活探针：nova-btn-secondary 的底色应等于 control-bg token；层被吞则 computed 透明 */
const primitivesProbe = `(() => {
  const el = document.createElement('div')
  el.className = 'nova-btn nova-btn-secondary'
  document.body.appendChild(el)
  const cs = getComputedStyle(el)
  const out = {
    bg: cs.backgroundColor,
    radius: cs.borderRadius,
    height: cs.height,
    controlBgVar: getComputedStyle(document.documentElement).getPropertyValue('--nova-color-control-bg').trim(),
    inkVar: getComputedStyle(document.documentElement).getPropertyValue('--nova-color-accent-default').trim(),
    mutedVar: getComputedStyle(document.documentElement).getPropertyValue('--nova-color-accent-muted').trim(),
  }
  el.remove()
  return out
})()`

const savedRow = `(() => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  if (!aside) return null
  return [...aside.querySelectorAll('div.group')].map(r => r.querySelector('button')?.getAttribute('title') ?? '')
})()`

/** 会话行 computed 背景与类名（按 title 定位） */
const rowProbe = (title: string) => `(() => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  if (!aside) return null
  const r = [...aside.querySelectorAll('div.group')].find(x => x.querySelector('button')?.getAttribute('title') === ${JSON.stringify(title)})
  if (!r) return null
  return { bg: getComputedStyle(r).backgroundColor, cls: r.className }
})()`

/** checkbox accent-color 探针（按 aria-label 或容器内序号定位） */
const cbProbe = (sel: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)})
  if (!el) return null
  return { accent: getComputedStyle(el).accentColor, checked: el.checked, cls: el.className }
})()`

/** 按钮探针：类名 + computed 关键量 */
const btnProbe = (text: string, scope = 'document') => `(() => {
  const b = [...${scope}.querySelectorAll('button')].find(x => (x.textContent ?? '').trim().includes(${JSON.stringify(text)}))
  if (!b) return null
  const cs = getComputedStyle(b)
  return { cls: b.className, bg: cs.backgroundColor, radius: cs.borderRadius, height: cs.height, transform: cs.transform, shadow: cs.boxShadow }
})()`

test('T-177 P2 UIUX 走查', async () => {
  test.setTimeout(900_000)
  const dir = `${RUN}/stage`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/走查靶.md`, '# 走查靶\n\n样例段落。\n')
  fs.writeFileSync(`${vault}/附件.txt`, '走查用文本附件\n')
  writeHomeConfig(`${dir}/home`, vault)
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswer: '走查回答。' })
  const { server: searchSrv } = await startSearchMock(SEARCH_PORT)
  seedAi(`${dir}/home`, {
    base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed',
    research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, max_sub_questions: 5, max_sources: 10 },
  })
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 30 && !up; i++) { await sleep(1000); try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {} }
  expect(up, 'vite dev 未就绪').toBe(true)
  const errors: string[] = []
  const app: App = await launchApp(await pickPort(9496), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  app.page.on('pageerror', e => errors.push(String(e)))
  app.page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`) })
  const report: Record<string, unknown> = {}
  try {
    const page = app.page
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载').toBe('ok')
    await shot(page, '01-home')

    // ---- 原语层存活（index.css 注释被插入破坏的风险探针）----
    const prim = await page.evaluate(primitivesProbe)
    report.primitives = prim
    // computed backgroundColor 恒为 rgb() 形，token 原值可能写 #hex——同色异写需归一后再比
    const toRgb = (c: string) => {
      const m = c.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
      return m ? `rgb(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)})` : c
    }
    soft(toRgb(prim.bg), 'components 原语层被吞：nova-btn-secondary 无底色').toBe(toRgb(prim.controlBgVar))

    // ---- 研究链 → ResearchCard 到报告门（芯片/ghost 按钮面）----
    await page.evaluate(`window.nova.invoke('research_set_config', { patch: { engines: ['tavily'], tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
    await page.keyboard.press('Control+j')
    expect(await until(page, `!!document.querySelector('aside textarea')`, 8000, 300), '坞开').toBeTruthy()
    await page.evaluate(`(() => {
      const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
      if (sw && sw.getAttribute('aria-checked') !== 'true') sw.click()
      return true
    })()`)
    await typeInChat(page, '调研本地优先知识库的检索机制')
    await page.evaluate(`(() => {
      const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
      const btn = [...(root?.querySelectorAll('button') ?? [])].find(b => ['发送', '开始研究'].includes((b.textContent ?? '').trim()))
      btn?.click(); return true
    })()`)
    let gate = false
    for (let t = 0; t < 240000 && !gate; t += 500) {
      const card = await page.evaluate(`(() => {
        const cards = [...document.querySelectorAll('[aria-label^="研究任务："]')]
        return cards.map(c => c.querySelector('span.rounded-full')?.textContent ?? '').join('|')
      })()`)
      if (card.includes('待确认')) gate = true
      else await sleep(500)
    }
    expect(gate, '研究卡到报告确认门').toBe(true)
    report.researchBtns = await page.evaluate(`(() => {
      const card = [...document.querySelectorAll('[aria-label^="研究任务："]')][0]
      if (!card) return null
      return [...card.querySelectorAll('button')].map(b => ({ text: (b.textContent ?? '').trim().slice(0, 24), cls: b.className }))
    })()`)
    await shot(page, '20-research-card')

    // ---- ② AI 会话：两条会话 + 活动行高亮 ----
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+j')
    await page.evaluate(modeBtn('AI助手'))
    expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 模式开').toBeTruthy()
    await typeInChat(page, '走查问题一')
    await chatSend(page)
    expect(await until(page, `${savedRow} && (${savedRow}).some(t => t.includes('走查问题一'))`, 30000, 400), '落库行').toBeTruthy()
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    expect(await until(page, `${savedRow} && (${savedRow}).some(t => t === '新对话')`, 8000, 300), '新对话行').toBeTruthy()
    // 草稿「新对话」行 = 当前活动会话 → 应有 soft-2 高亮；随后点历史行看切换
    const rowDraftOn = await page.evaluate(rowProbe('新对话'))
    report.activeRowDraft = rowDraftOn
    soft(rowDraftOn && rowDraftOn.bg, '草稿活动行应为 bg-accent-soft-2（rgba(13,13,13,0.16)）').toBe('rgba(13, 13, 13, 0.16)')
    await shot(page, '02a-ai-draft-active')
    await page.evaluate(`(() => {
      const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
      ;[...aside.querySelectorAll('div.group')].find(x => x.querySelector('button')?.getAttribute('title')?.includes('走查问题一'))?.querySelector('button')?.click()
      return true
    })()`)
    await sleep(500)
    const rowOn = await page.evaluate(rowProbe('走查问题一'))
    const rowOff = await page.evaluate(rowProbe('新对话'))
    report.activeRow = { on: rowOn, off: rowOff, expect: 'rgba(13, 13, 13, 0.16)' }
    soft(rowOn && rowOn.bg, '点选历史行后其应为 bg-accent-soft-2（rgba(13,13,13,0.16)）').toBe('rgba(13, 13, 13, 0.16)')
    if (rowOff) soft(rowOff.bg, '切走后草稿行应无底色').toBe('rgba(0, 0, 0, 0)')
    await shot(page, '02b-ai-history-active')

    // ---- ①a 设置-智能体 checkbox ----
    await page.evaluate(modeBtn('设置（Ctrl+,）'))
    expect(await until(page, settingsOpen, 8000, 300), '设置开').toBeTruthy()
    await page.evaluate(`[...document.querySelector('[role="dialog"][aria-modal="true"]').querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '智能体')?.click()`)
    await sleep(600)
    report.agentCbs = await page.evaluate(`(() => {
      const d = document.querySelector('[role="dialog"][aria-modal="true"]')
      return [...d.querySelectorAll('input[type="checkbox"]')].map(c => ({ accent: getComputedStyle(c).accentColor, checked: c.checked, cls: c.className.slice(0, 60) }))
    })()`)
    // 勾一个看勾选色
    await page.evaluate(`(() => {
      const c = document.querySelector('[role="dialog"][aria-modal="true"] input[type="checkbox"]')
      if (c && !c.checked) c.click()
      return true
    })()`)
    await sleep(400)
    report.agentCbAfter = await page.evaluate(cbProbe('[role="dialog"][aria-modal="true"] input[type="checkbox"]'))
    await shot(page, '10-settings-agents')

    // ---- ①b/④ 设置-插件 checkbox + nova-btn 按钮 ----
    await page.evaluate(`[...document.querySelector('[role="dialog"][aria-modal="true"]').querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '插件')?.click()`)
    await sleep(600)
    report.pluginCbs = await page.evaluate(`(() => {
      const d = document.querySelector('[role="dialog"][aria-modal="true"]')
      return [...d.querySelectorAll('input[type="checkbox"]')].map(c => ({ accent: getComputedStyle(c).accentColor, checked: c.checked, cls: c.className.slice(0, 60) }))
    })()`)
    const btnTexts = ['拉取索引', '刷新', '从文件夹安装', '从 zip 安装', '配置', '卸载', '打开面板']
    report.pluginBtns = {}
    for (const t of btnTexts) report.pluginBtns[t] = await page.evaluate(btnProbe(t, `document.querySelector('[role="dialog"][aria-modal="true"]')`))
    await shot(page, '11-settings-plugins')
    // 按压反馈：真鼠标按下读 transform（active → scale(0.97)）
    const press = page.locator('[role="dialog"][aria-modal="true"] button', { hasText: '从文件夹安装' }).first()
    const bb = await press.boundingBox()
    if (bb) {
      await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2)
      await page.mouse.down()
      await sleep(150)
      report.pressTransform = await page.evaluate(`getComputedStyle([...document.querySelector('[role="dialog"][aria-modal="true"]').querySelectorAll('button')].find(b => (b.textContent ?? '').trim().includes('从文件夹安装'))).transform`)
      await page.mouse.up()
    }
    soft(String(report.pressTransform), 'nova-btn 按压应有 scale 反馈').not.toBe('none')
    await page.keyboard.press('Escape')

    // ---- ①c 消息通道归档开关 checkbox ----
    await page.evaluate(modeBtn('消息通道'))
    await sleep(800)
    report.archiveCb = await page.evaluate(cbProbe('input[aria-label="消息归档开关"]'))
    await page.evaluate(`(() => { const c = document.querySelector('input[aria-label="消息归档开关"]'); if (c && !c.checked) c.click(); return true })()`)
    await sleep(400)
    report.archiveCbAfter = await page.evaluate(cbProbe('input[aria-label="消息归档开关"]'))
    await shot(page, '30-messaging-archive')

    // ---- ③ 空态：自动化 / 项目 ----
    await page.evaluate(modeBtn('自动化'))
    await sleep(900)
    report.autoEmpty = await page.evaluate(`(() => {
      const d = document.querySelector('div.py-10.text-center')
      if (!d) return null
      const ps = [...d.querySelectorAll('p')]
      const dr = d.getBoundingClientRect()
      const pr = ps[0]?.getBoundingClientRect()
      return {
        lines: ps.map(p => (p.textContent ?? '').trim()),
        align: getComputedStyle(d).textAlign,
        colors: ps.map(p => getComputedStyle(p).color),
        sizes: ps.map(p => getComputedStyle(p).fontSize),
        centerDelta: pr ? Math.abs((pr.left + pr.width / 2) - (dr.left + dr.width / 2)) : null,
      }
    })()`)
    await shot(page, '40-automation-empty')
    await page.evaluate(modeBtn('项目'))
    await sleep(900)
    report.projEmpty = await page.evaluate(`(() => {
      const d = document.querySelector('div.mt-6.text-center')
      if (!d) return null
      const ps = [...d.querySelectorAll('p')]
      const dr = d.getBoundingClientRect()
      const pr = ps[0]?.getBoundingClientRect()
      return {
        lines: ps.map(p => (p.textContent ?? '').trim()),
        align: getComputedStyle(d).textAlign,
        colors: ps.map(p => getComputedStyle(p).color),
        sizes: ps.map(p => getComputedStyle(p).fontSize),
        centerDelta: pr ? Math.abs((pr.left + pr.width / 2) - (dr.left + dr.width / 2)) : null,
      }
    })()`)
    await shot(page, '41-projects-empty')

    // ---- ④ FilePreview 按钮（打开 txt 预览）----
    await page.evaluate(modeBtn('知识库'))
    await sleep(600)
    // 动态导入在 page.evaluate 字符串里跑（渲染进程 vite 运行时模块），静态导入不可达
    await page.evaluate(`(async () => { const m = await import('/src/lib/store.ts'); await m.openPath('附件.txt'); return true })()`)
    await sleep(1200)
    report.filePreviewBtn = await page.evaluate(btnProbe('插入相对路径链接'))
    await shot(page, '50-file-preview')

    // ---- ⑤ 全程零 JS 错 ----
    fs.writeFileSync(`${RUN}/report.json`, JSON.stringify(report, null, 2))
    expect(errors, `JS 错误：${errors.join(' | ')}`).toEqual([])
  } finally {
    await stopAll()
    vite?.kill()
    vite = null
    try { const { promise, resolve } = Promise.withResolvers<void>(); aiSrv.close(() => resolve()); await promise } catch {}
    try { const { promise, resolve } = Promise.withResolvers<void>(); searchSrv.close(() => resolve()); await promise } catch {}
  }
})
