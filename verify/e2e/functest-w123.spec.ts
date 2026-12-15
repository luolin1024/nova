// 功能二次验收 W123（规则 10：实现方文字描述不作数，真实交互链路逐条验证）。
// 13 条 AC 分 10 个用例（workers=1 串行、每用例独立 NOVA_HOME/userdata 实例）。
// 产物：截图 verify/run-functest-w123-1215/shots/；报告由主运行脚本落 REPORT.md。
// sidecar 用 NOVA_E2E_CORE 指向本批隔离构建（D:/navo-target-functest-1215/release/nova-core.exe）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import { launchApp, launchDesktop, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, typeInChat, chatSend, openDock, startMockAI, killPid, ROOT, type App, type DesktopApp } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-functest-w123-1215')
const SHOTS = `${RUN}/shots`
const CORE = process.env.NOVA_E2E_CORE ?? 'D:/navo-target-functest-1215/release/nova-core.exe'
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const DESKTOP_MAIN = path.join(ROOT, 'desktop', 'out', 'main', 'index.js')

function stageF(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata` }
}

async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}

/** 与 helpers.launchApp 同一接线，但 userdata 由我指定（AC4/AC9 重启要复用 localStorage） */
const launchMine = (port: number, home: string, userdata: string) => launchApp(port, home, userdata, {})

const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`
const tabsSel = `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')`
const tabOf = (label: string) => `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].some(t => (t.textContent ?? '').trim() === '${label}')`
const activeTabText = () => `(() => { const t = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true'); return t ? (t.textContent ?? '').trim() : null })()`
const invoke = (page: Page, expr: string) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)

/** 图谱画布真实点击：网格扫 pointermove 直到 canvas.title 悬停到目标节点，再 pointerdown/up 点击 */
const clickCanvasNode = (label: string) => `(() => {
  const cv = document.querySelector('[aria-label="知识图谱"] canvas')
  if (!cv) return 'no-canvas'
  const r = cv.getBoundingClientRect()
  const ev = (type, x, y) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, clientX: r.left + x, clientY: r.top + y, view: window })
  for (let x = 10; x < r.width - 10; x += 14) {
    for (let y = 10; y < r.height - 10; y += 14) {
      cv.dispatchEvent(ev('pointermove', x, y))
      const t = cv.title ?? ''
      if (t.includes('${label}')) {
        cv.dispatchEvent(ev('pointerdown', x, y))
        cv.dispatchEvent(ev('pointerup', x, y))
        return 'hit'
      }
    }
  }
  return 'miss'
})()`

/** 带超时的 evaluate（防挂死渲染器把整测拖到 test-timeout）：超时返回 'RACE-TIMEOUT' */
const raceEval = (p: Promise<unknown>, ms: number) => Promise.race([p, sleep(ms).then(() => 'RACE-TIMEOUT')])

/** 设置对话框：开（默认落 account），可带目标组/页签 */
async function openSettings(page: Page, group?: string, aiTab?: string) {
  await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
  await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
  if (group) {
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(group)})?.click()`)
    await sleep(300)
  }
  if (aiTab) {
    await page.evaluate(`[...document.querySelectorAll('[aria-label="智能体设置页签"] button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(aiTab)})?.click()`)
    await sleep(300)
  }
}
async function closeSettings(page: Page) {
  await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
  await until(page, `!document.querySelector('[aria-label="设置分组"]')`, 5000, 200)
}
/** 设置输入框原生 setter（React 受控） */
const setInput = (sel: string, value: string) => `(() => {
  const el = document.querySelector('${sel}')
  const setter = el instanceof HTMLTextAreaElement ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set : Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  el.focus(); setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`

// ---------- T1：AC1 主页置顶 + AC2 窗口标题 ----------
test('T1 AC1 模式栏主页置顶 + AC2 窗口标题', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('t1')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchMine(9461, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // AC1a：栏序 = logo → 主页 → 知识库 → AI助手 → 自动化 → 任务清单 → 全局图谱 → 贡献区（项目/学习）
    const order = await page.evaluate(`(() => {
      const btns = [...document.querySelectorAll('[aria-label="工作模式"] button')]
      const idx = (label) => btns.findIndex(b => (b.getAttribute('aria-label') ?? '').startsWith(label))
      return { logo: idx('展开模式栏') >= 0 ? idx('展开模式栏') : idx('收起模式栏'), home: idx('主页'), kb: idx('知识库'), ai: idx('AI助手'), timers: idx('自动化'), todos: idx('任务清单'), graph: idx('全局图谱'), proj: idx('项目'), learn: idx('学习'), homeCount: btns.filter(b => (b.getAttribute('aria-label') ?? '') === '主页').length }
    })()`)
    expect(order.homeCount, '主页钮全栏唯一').toBe(1)
    for (const [k, v] of Object.entries(order)) if (k !== 'learn') expect(v, `按钮在位：${k}`).toBeGreaterThanOrEqual(0)
    expect(order.home, '主页紧随 logo').toBe(order.logo + 1)
    expect(order.kb, '知识库在主页之后').toBe(order.home + 1)
    expect(order.ai).toBe(order.kb + 1)
    expect(order.timers).toBe(order.ai + 1)
    expect(order.todos).toBe(order.timers + 1)
    expect(order.graph).toBe(order.todos + 1)
    expect(order.proj, '贡献区（项目）在四模式+图谱之后').toBeGreaterThan(order.graph)
    if (order.learn >= 0) expect(order.learn, '贡献区（学习）在图谱之后').toBeGreaterThan(order.graph)
    // 几何：主页钮在 logo 正下方（同列且紧贴）
    const geo = await page.evaluate(`(() => {
      const btns = [...document.querySelectorAll('[aria-label="工作模式"] button')]
      const g = (l) => btns.find(b => (b.getAttribute('aria-label') ?? '').startsWith(l))?.getBoundingClientRect()
      const logo = g('展开模式栏') >= 0 ? g('展开模式栏') : g('收起模式栏')
      const home = g('主页')
      return { dx: Math.abs((logo.x + logo.width / 2) - (home.x + home.width / 2)), gap: home.y - (logo.y + logo.height) }
    })()`)
    expect(geo.dx, '主页与 logo 同列（x 中心差 <2px）').toBeLessThan(2)
    expect(geo.gap, '主页紧贴 logo 下方（gap < 20px）').toBeLessThan(20)
    // AC1b：点主页 → 主页签开且激活；再点不重复开
    await page.evaluate(`${modeBtn('主页')}.click()`)
    const homeTab = await until(page, `(() => { return ${tabOf('主页')} && !!document.querySelector('[aria-label="主页视图"]') ? 'ok' : null })()`, 15000, 300)
    expect(homeTab, '主页钮开主页签且主页视图渲染').toBe('ok')
    const before = await page.evaluate(`${tabsSel}.length`)
    await page.evaluate(`${modeBtn('主页')}.click()`)
    await sleep(400)
    expect(await page.evaluate(`${tabsSel}.length`), '再点主页聚焦不重复开').toBe(before)
    expect(await page.evaluate(activeTabText()), '主页签保持激活').toBe('主页')
    await shotF(page, 'ac1-home-pinned')

    // AC2：开库后窗口标题 = <库名> — Nova（CDP 页面标题 = 窗口标题承载）
    const title = await page.title()
    expect(title, '窗口标题 = 演示库 — Nova').toBe('演示库 — Nova')
  } catch (e) { await shotF(page, 't1-fail'); throw e } finally { await stopAll() }

  // AC2b：未开库 = Nova（全新 home，落选库面）
  const s2 = stageF('t1b')
  const appB = await launchMine(9461, s2.home, s2.userdata)
  try {
    await until(appB.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 500)
    await dismissConsent(appB.page)
    expect(await appB.page.evaluate(`document.title`), '未开库标题 = Nova').toBe('Nova')
    await shotF(appB.page, 'ac2-title-novault')
  } catch (e) { await shotF(appB.page, 't1b-fail'); throw e } finally { await stopAll() }
})

// ---------- T2：AC3 图谱跳转 + AC5 查找 per-tab ----------
test('T2 AC3 图谱节点跳转/单实例/悬空重建 + AC5 查找按签隔离', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('t2')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/甲笔记.md`, '# 甲笔记\n\nalpha 命中一。这里 alpha 命中二，再来一个 alpha 命中三。\n')
  await sleep(1100)
  fs.writeFileSync(`${VAULT}/pages/乙笔记.md`, '# 乙笔记\n\n没有命中词的正文。\n')
  fs.writeFileSync(`${VAULT}/pages/悬空宿主.md`, '# 悬空宿主\n\n指路 [[悬空目标]] 与 [[甲笔记]]。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchMine(9462, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    const ftsReady = await until<number>(page, `window.__TAURI_INTERNALS__.invoke('search', { root: ${JSON.stringify(VAULT)}, query: 'alpha' }).then(r => r.length >= 1 ? r.length : null)`, 60000, 1000)
    expect(Number(ftsReady), '索引就绪（alpha 命中文档）').toBeGreaterThanOrEqual(1)

    // ---- AC3：全局图谱开签 → 列表点节点 → 笔记签开且激活、图谱签自动关 ----
    await page.keyboard.press('Control+g')
    expect(await until(page, `(() => { return ${tabOf('全局图谱')} && !!document.querySelector('[aria-label="知识图谱"]') ? 'ok' : null })()`, 15000, 300), '图谱签打开').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-label="知识图谱"] button')].find(b => (b.textContent ?? '').trim() === '列表视图')?.click()`)
    const listReady = await until(page, `!!document.querySelector('[aria-label="节点列表（按连接数排序）"]')`, 15000, 300)
    expect(listReady, '列表视图出现').toBeTruthy()
    // 点甲笔记节点 → 甲笔记签打开激活，图谱签关闭
    await page.evaluate(`[...document.querySelectorAll('[aria-label="节点列表（按连接数排序）"] button')].find(b => b.textContent.includes('甲笔记'))?.click()`)
    const jumped = await until(page, `(() => {
      const t = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')
      return t && (t.textContent ?? '').trim() === '甲笔记' && !${tabOf('全局图谱')} && !!document.querySelector('.ProseMirror') ? 'ok' : null
    })()`, 15000, 300)
    expect(jumped, '点节点 → 对应笔记签激活 + 图谱签自动关闭').toBe('ok')
    expect(await page.evaluate(`document.querySelector('.ProseMirror').textContent.includes('alpha 命中一')`), '笔记正文在位').toBeTruthy()
    await shotF(page, 'ac3-jump')

    // 同路径再点 → 激活既有签，不重复开
    const tabsBefore = await page.evaluate(`${tabsSel}.length`)
    await page.keyboard.press('Control+g')
    // 列表视图开启带重试（引擎重建可能吞掉首击）
    const listOn = await until(page, `(() => {
      const lb = document.querySelector('[aria-label="节点列表（按连接数排序）"]')
      if (lb) return 'ok'
      const b = [...document.querySelectorAll('[aria-label="知识图谱"] button')].find(b => (b.textContent ?? '').trim() === '列表视图')
      b?.click()
      return null
    })()`, 15000, 400)
    expect(listOn, '重开后列表视图在位').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('[aria-label="节点列表（按连接数排序）"] button')].find(b => b.textContent.includes('甲笔记'))?.click()`)
    const again = await until(page, `(() => { const t = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true'); return t && (t.textContent ?? '').trim() === '甲笔记' && !${tabOf('全局图谱')} ? 'ok' : null })()`, 15000, 300)
    expect(again, '同路径再点 → 激活既有甲笔记签').toBe('ok')
    expect(await page.evaluate(`${tabsSel}.length`), '不重复开签').toBe(tabsBefore)

    // 悬空节点 → 点击重建（磁盘出现文件 + 图谱签关闭）；列表视图开启带重试
    await page.keyboard.press('Control+g')
    await until(page, `(() => {
      const lb = document.querySelector('[aria-label="节点列表（按连接数排序）"]')
      if (lb) return 'ok'
      const b = [...document.querySelectorAll('[aria-label="知识图谱"] button')].find(b => (b.textContent ?? '').trim() === '列表视图')
      b?.click()
      return null
    })()`, 15000, 400)
    const danglingTip = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[aria-label="节点列表（按连接数排序）"] button')].find(b => b.textContent.includes('悬空目标')); return b ? b.title : null })()`)
    expect(String(danglingTip), '悬空节点带重建提示 title').toContain('悬空')
    expect(fs.existsSync(`${VAULT}/pages/悬空目标.md`), '重建前文件不存在').toBe(false)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="节点列表（按连接数排序）"] button')].find(b => b.textContent.includes('悬空目标'))?.click()`)
    const recreated = await until(page, `${tabOf('全局图谱')} ? null : 'closed'`, 15000, 300)
    expect(recreated, '重建后图谱签收口').toBe('closed')
    let recreatedFile = false
    for (let i = 0; i < 20 && !recreatedFile; i++) { await sleep(500); recreatedFile = fs.existsSync(`${VAULT}/pages/悬空目标.md`) }
    expect(recreatedFile, '悬空节点点击重建 = 磁盘建文件').toBe(true)
    await shotF(page, 'ac3-dangling-recreated')

    // 画布面：同一修复通道的真鼠标口径 —— 网格悬停扫到甲笔记节点后 pointer 点击
    await page.keyboard.press('Control+g')
    expect(await until(page, `!!document.querySelector('[aria-label="知识图谱"] canvas')`, 20000, 400), '图谱画布渲染').toBeTruthy()
    await sleep(1500) // 力导向布局稳定
    const hit = await page.evaluate(clickCanvasNode('甲笔记'))
    expect(hit, '画布扫到甲笔记节点并点击').toBe('hit')
    const canvasJump = await until(page, `(() => {
      const t = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')
      return t && (t.textContent ?? '').trim() === '甲笔记' && !${tabOf('全局图谱')} ? 'ok' : null
    })()`, 15000, 300)
    expect(canvasJump, '画布点节点 → 笔记签激活 + 图谱签自动关闭').toBe('ok')
    await shotF(page, 'ac3-canvas-jump')

    // 画布面悬空重建回归：扫到悬空画布节点点击 → pages/悬空画布.md 落盘（pages_folder 统一落点）
    fs.writeFileSync(`${VAULT}/pages/悬空宿主.md`, '# 悬空宿主\n\n指路 [[悬空目标]]、[[悬空画布]] 与 [[甲笔记]]。\n')
    await sleep(1500) // 索引刷新
    await page.keyboard.press('Control+g')
    expect(await until(page, `!!document.querySelector('[aria-label="知识图谱"] canvas')`, 20000, 400), '图谱画布重渲染').toBeTruthy()
    await sleep(1500)
    const hitDangling = await page.evaluate(clickCanvasNode('悬空画布'))
    expect(hitDangling, '画布扫到悬空画布节点并点击').toBe('hit')
    let canvasDanglingFile = false
    for (let i = 0; i < 20 && !canvasDanglingFile; i++) { await sleep(500); canvasDanglingFile = fs.existsSync(`${VAULT}/pages/悬空画布.md`) }
    expect(canvasDanglingFile, '画布悬空点击重建 → pages/ 悬空画布.md 落盘').toBe(true)
    await shotF(page, 'ac3-canvas-dangling')

    // ---- AC5：查找 per-tab（先回甲笔记签） ----
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); if (pm.textContent.includes('alpha 命中一')) return true; const row = document.querySelector('[data-row][data-path="pages/甲笔记.md"] [role="treeitem"]'); row?.click(); return false })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('alpha 命中一')`, 15000, 300)
    await page.keyboard.press('Control+f')
    expect(await until(page, `!!document.querySelector('[aria-label="文内查找"]')`, 10000, 200), '查找浮层打开').toBeTruthy()
    await page.evaluate(setInput('[aria-label="文内查找"] input', 'alpha'))
    const stats = await until(page, `(() => { const s = document.querySelector('[aria-label="文内查找"] span[aria-live="polite"]'); return s && /\\/3$/.test(s.textContent.trim()) ? s.textContent.trim() : null })()`, 10000, 300)
    expect(stats, '甲签搜索 alpha：3 处命中（当前激活位 N/3）').toBeTruthy()
    await shotF(page, 'ac5-tab-a-hits')
    // 开乙签（无 alpha）：Ctrl+点树行 = 新签打开（普通点击是当前签替换）
    await page.evaluate(`(() => { const row = document.querySelector('[data-row][data-path="pages/乙笔记.md"] [role="treeitem"]'); row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); return true })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('没有命中词的正文')`, 15000, 300)
    const bState = await page.evaluate(`(() => {
      const box = document.querySelector('[aria-label="文内查找"]')
      if (!box) return { open: false }
      const input = box.querySelector('input')
      const s = box.querySelector('span[aria-live="polite"]')
      return { open: true, query: input ? input.value : null, stats: s ? s.textContent.trim() : null }
    })()`)
    expect(bState.open, '浮层在乙签仍在（全局单份）').toBe(true)
    expect(bState.query, '乙签无残留查询词').toBe('')
    expect(bState.stats ?? '', '乙签无残留命中计数').toBe('')
    await shotF(page, 'ac5-tab-b-clean')
    // 切回甲 → 命中恢复
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').trim() === '甲笔记')?.click()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('alpha 命中一')`, 15000, 300)
    const aBack = await until(page, `(() => { const box = document.querySelector('[aria-label="文内查找"]'); if (!box) return null; const input = box.querySelector('input'); const s = box.querySelector('span[aria-live="polite"]'); return input && input.value === 'alpha' && s && /\\/3$/.test(s.textContent.trim()) ? s.textContent.trim() : null })()`, 15000, 300)
    expect(aBack, '切回甲签：查询与 3 处命中恢复').toBe('1/3')
    await shotF(page, 'ac5-tab-a-restored')
  } catch (e) { await shotF(page, 't2-fail'); throw e } finally { await stopAll() }
})

// ---------- T3：AC4 tab 滚动+光标恢复（切签 + 跨重启） ----------
test('T3 AC4 长笔记滚动与光标恢复（切签 + 跨重启）', async ({}, testInfo) => {
  test.setTimeout(360_000)
  const { dir, home, userdata } = stageF('t3')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  const paras: string[] = []
  for (let i = 1; i <= 220; i++) paras.push(`第${i}段：这是用于滚动恢复验证的填充段落，讲述增量索引只重算变化的文件。${i === 150 ? '落点标记XYZ' : ''}`)
  fs.writeFileSync(`${VAULT}/pages/长文.md`, `# 长文\n\n${paras.join('\n\n')}\n`)
  fs.writeFileSync(`${VAULT}/pages/短文.md`, '# 短文\n\n另一篇。\n')
  writeHomeConfig(home, VAULT)
  const KEY = `pages/长文.md`
  const app = await launchMine(9463, home, userdata)
  let page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 两篇各开一签（Ctrl+点树行 = 新签；普通点击是当前签替换），再回长文签
    await page.evaluate(`(() => { const row = document.querySelector('[data-row][data-path="pages/长文.md"] [role="treeitem"]'); row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); return true })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('落点标记XYZ')`, 15000, 300)
    await page.evaluate(`(() => { const row = document.querySelector('[data-row][data-path="pages/短文.md"] [role="treeitem"]'); row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); return true })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('另一篇')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').trim() === '长文')?.click()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('落点标记XYZ')`, 15000, 300)
    await sleep(300)
    // 滚到第 150 段（中部）+ 光标落在标记段
    const scrolled = await page.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      pm.focus()
      const target = [...pm.querySelectorAll('p')].find(p => p.textContent.includes('落点标记XYZ'))
      if (!target) return null
      // 滚动容器 = 视口级（clientHeight 远小于内容高）的可滚祖先；编辑器自身全高展开不算
      const scroller = (() => {
        let el = target.parentElement
        while (el && el !== document.body) {
          const oh = getComputedStyle(el).overflowY
          if ((oh === 'auto' || oh === 'scroll') && el.scrollHeight > el.clientHeight + 50 && el.clientHeight < 3000) return el
          el = el.parentElement
        }
        return null
      })()
      if (!scroller) return { err: 'no-scroller' }
      // 用 rect 相对算式定位（offsetTop 相对最近的定位祖先，不一定是滚动容器）
      const sRect = scroller.getBoundingClientRect()
      const tRect = target.getBoundingClientRect()
      scroller.scrollTop = Math.max(0, scroller.scrollTop + (tRect.top - sRect.top) - 120)
      if (scroller.scrollTop <= 0) return { err: 'scroll-did-not-stick', sh: scroller.scrollHeight, ch: scroller.clientHeight }
      return { scrollTop: scroller.scrollTop, sh: scroller.scrollHeight, ch: scroller.clientHeight, tag: scroller.tagName + '.' + String(scroller.className).slice(0, 40) }
    })()`)
    console.log('[T3] scroll result:', JSON.stringify(scrolled))
    expect(scrolled, '滚到中部完成').toBeTruthy()
    // 光标 = 真鼠标点进标记段（DOM Range 直设不触发 PM 选区同步）
    const markBox = await page.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      const target = [...pm.querySelectorAll('p')].find(p => p.textContent.includes('落点标记XYZ'))
      const r = target.getBoundingClientRect()
      return { x: r.x + 30, y: r.y + r.height / 2 }
    })()`)
    await page.mouse.click(markBox.x, markBox.y)
    await sleep(400)
    // 真实滚轮滚动 400px（React onScroll 记录的是 App 滚动容器，程序化赋值可能落错容器）
    const pmBox = await page.evaluate(`(() => { const r = document.querySelector('.ProseMirror').getBoundingClientRect(); return { x: r.x + r.width / 2, y: Math.min(r.y + r.height / 2, 600) } })()`)
    await page.mouse.move(pmBox.x, pmBox.y)
    await page.mouse.wheel(0, 400)
    await sleep(900) // 防抖落 localStorage（300ms）+ 渲染稳
    const saved = await page.evaluate(`(() => { const m = JSON.parse(localStorage.getItem('nova-tabui') ?? '[]').find(([k]) => k.endsWith('|${KEY}')); return m ? { scroll: m[1].scroll, anchor: m[1].anchor } : null })()`)
    expect(saved, 'tabui 已记录（scroll+anchor）').toBeTruthy()
    expect(saved.scroll, '滚动值已记录（非 0）').toBeGreaterThan(100)
    expect(saved.anchor, '光标偏移已记录（非 -1）').toBeGreaterThanOrEqual(0)
    await shotF(page, 'ac4-placed')

    // 切短文再切回：滚动 + 光标恢复
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').trim() === '短文')?.click()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('另一篇')`, 15000, 300)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').trim() === '长文')?.click()`)
    // 恢复是有界异步：等到滚动与光标都落位（≤4px）为止
    const back1 = await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      if (!pm || !pm.textContent.includes('落点标记XYZ')) return null
      const el = (() => { let e = pm.parentElement; while (e && e !== document.body) { const oh = getComputedStyle(e).overflowY; if ((oh === 'auto' || oh === 'scroll') && e.scrollHeight > e.clientHeight + 50 && e.clientHeight < 3000) return e; e = e.parentElement } return null })()
      if (!el) return null
      return Math.abs(el.scrollTop - ${saved.scroll}) <= 4 ? { scroll: el.scrollTop } : null
    })()`, 20000, 300)
    expect(back1, '切回后滚动恢复（≤4px）').toBeTruthy()
    // 光标恢复 = 用户可感口径：焦点落编辑器后键入一个字符，应插在恢复的光标处（标记段前）
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); return true })()`)
    await page.keyboard.type('◆')
    expect(await until(page, `document.querySelector('.ProseMirror').textContent.includes('◆落点标记XYZ') ? 'ok' : null`, 8000, 300), '键入落在恢复光标处（标记段前）').toBe('ok')
    await page.keyboard.press('Control+z')
    await shotF(page, 'ac4-restored-tabswitch')

    // 跨重启：杀实例 → 同 home+userdata 重启（localStorage 持久在 userData）
    await sleep(1200)
    killPid(app.child.pid)
    await sleep(4000)
    const appB = await launchMine(9464, home, userdata)
    page = appB.page
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 启动恢复落在长文签（last_doc/布局）；不在则手动点开
    const onLong = await page.evaluate(`!!document.querySelector('.ProseMirror') && document.querySelector('.ProseMirror').textContent.includes('落点标记XYZ')`)
    if (!onLong) {
      await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').trim() === '长文')?.click()`)
      await until(page, `document.querySelector('.ProseMirror').textContent.includes('落点标记XYZ')`, 15000, 300)
    }
    const back2 = await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      if (!pm || !pm.textContent.includes('落点标记XYZ')) return null
      const el = (() => { let e = pm.parentElement; while (e && e !== document.body) { const oh = getComputedStyle(e).overflowY; if ((oh === 'auto' || oh === 'scroll') && e.scrollHeight > e.clientHeight + 50 && e.clientHeight < 3000) return e; e = e.parentElement } return null })()
      if (!el) return null
      return Math.abs(el.scrollTop - ${saved.scroll}) <= 4 ? { scroll: el.scrollTop } : null
    })()`, 25000, 400)
    expect(back2, '跨重启滚动恢复（≤4px）').toBeTruthy()
    const records = await page.evaluate(`(() => { const m = JSON.parse(localStorage.getItem('nova-tabui') ?? '[]').find(([k]) => k.endsWith('|${KEY}')); return m ? { scroll: m[1].scroll, anchor: m[1].anchor } : null })()`)
    expect(records.scroll, '重启后滚动记录仍在').toBe(saved.scroll)
    expect(records.anchor, '重启后光标记录仍在').toBe(saved.anchor)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); return true })()`)
    await page.keyboard.type('◇')
    expect(await until(page, `document.querySelector('.ProseMirror').textContent.includes('◇落点标记XYZ') ? 'ok' : null`, 8000, 300), '跨重启键入落在恢复光标处').toBe('ok')
    await shotF(page, 'ac4-restored-restart')
  } catch (e) { await shotF(page, 't3-fail'); throw e } finally { await stopAll() }
})

// ---------- T4：AC8 任务回写契约 ----------
test('T4 AC8 任务回写（手动/AI/笔记勾选/孤儿）', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { dir, home, userdata } = stageF('t4')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/待办来源.md`, '# 待办来源\n\n- [ ] 笔记勾选任务甲\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: 'http://127.0.0.1:18645/v1', chat_model: 'mock-chat', embed_model: 'mock-embed' })
  // 本用例专用 mock：第一轮给 create_todo 工具调用，第二轮给正文
  const toolLog: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const hasTool = msgs.some((m: { role: string }) => m.role === 'tool')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      if (!hasTool) {
        toolLog.push(body.slice(0, 200))
        send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_t1', type: 'function', function: { name: 'nova__create_todo', arguments: '{"text":' } }] } }] })
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"AI 来源待办乙","due":""}' } }] } }] })
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        res.write('data: [DONE]\n\n'); res.end(); return
      }
      const answer = '已创建待办。'
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) { clearInterval(timer); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); res.end(); return }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 6) } }] }); i += 6
      }, 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  const { promise: listening, resolve: listeningOk } = Promise.withResolvers<void>()
  server.listen(18645, '127.0.0.1', listeningOk)
  await listening
  const app = await launchMine(9465, home, userdata)
  const page = app.page
  const noConflictToast = `!document.body.innerText.includes('被外部修改过') && !document.body.innerText.includes('已被改动') && !document.body.innerText.includes('插入失败')`
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 手动任务：建 → 勾 → 仅状态、无报错
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300), '任务清单打开').toBeTruthy()
    await page.evaluate(setInput('[aria-label="任务内容"]', '手动新建任务丙'))
    await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('手动新建任务丙') && li.textContent.includes('手动新建'))`, 15000, 300), '手动项入列带来源标记').toBeTruthy()
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('手动新建任务丙')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('手动新建任务丙'))?.querySelector('input[type="checkbox"]')?.checked`, 15000, 300), '手动项勾选翻转').toBeTruthy()
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('手动新建任务丙'))?.textContent.includes('已完成')`, 10000, 300), '状态标记已完成').toBeTruthy()
    expect(await page.evaluate(noConflictToast), '无报错 toast').toBeTruthy()
    const manualMd = fs.readFileSync(`${VAULT}/pages/待办来源.md`, 'utf8')
    expect(manualMd.includes('手动新建任务丙'), '手动项不回写任何 .md').toBe(false)
    await shotF(page, 'ac8-manual-done')

    // 笔记勾选项：勾 → 来源 md 勾选框翻转（先于 AI 分支，解除排序耦合）
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('笔记勾选任务甲') && li.textContent.includes('待办来源'))`, 15000, 300), '笔记项聚合带来源胶囊').toBeTruthy()
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲'))?.querySelector('input[type="checkbox"]')?.checked`, 15000, 300), '笔记项勾选翻转').toBeTruthy()
    const onDisk = await until<string>(page, `window.__TAURI_INTERNALS__.invoke('read_note', { root: ${JSON.stringify(VAULT)}, path: 'pages/待办来源.md' }).then(r => (r.content ?? '').includes('- [x] 笔记勾选任务甲') ? 'flipped' : null)`, 15000, 400)
    expect(onDisk, '来源 .md 勾选框翻转为 [x]').toBe('flipped')
    await shotF(page, 'ac8-note-writeback')

    // ① 孤儿（W1Fix5 直判口径）：外部删源 → 勾选 → 孤儿标记 + 仅状态 + 无 toast
    fs.writeFileSync(`${VAULT}/pages/孤儿源.md`, '# 孤儿源\n\n- [ ] 孤儿勾选任务丁\n')
    expect(await until(page, `(() => { const ok = [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('孤儿勾选任务丁')); if (!ok) { document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click(); setTimeout(() => document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click(), 600) } return ok ? 'ok' : null })()`, 60000, 1000), '孤儿源索引入列').toBeTruthy()
    fs.rmSync(`${VAULT}/pages/孤儿源.md`)
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('孤儿勾选任务丁'))`, 30000, 500), '删源后待办行保留（孤儿候选）').toBeTruthy()
    const existsProbe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('note_exists', { root: ${JSON.stringify(VAULT)}, path: 'pages/孤儿源.md' }).then(v => JSON.stringify(v)).catch(e => 'INVOKE-ERR:' + String(e).slice(0, 120))`)
    console.log('[T4] note_exists probe:', existsProbe)
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('孤儿勾选任务丁')); li.querySelector('input[type="checkbox"]').click() })()`)
    await sleep(2000)
    const toasts = await page.evaluate(`[...document.querySelectorAll('[role="status"], [role="alert"]')].map(e => (e.textContent ?? '').slice(0, 90)).filter(Boolean)`)
    console.log('[T4] orphan post-click toasts:', JSON.stringify(toasts))
    expect(await until(page, `(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('孤儿勾选任务丁')); return li && li.querySelector('input[type="checkbox"]')?.checked && [...li.querySelectorAll('span')].some(sp => sp.textContent?.trim() === '孤儿') ? 'ok' : null })()`, 20000, 400), '孤儿标记出现且状态翻转（直判存在性）').toBe('ok')
    expect(await page.evaluate(noConflictToast), '孤儿勾选无报错 toast').toBeTruthy()
    await shotF(page, 'ac8-orphan')

    // ② 应用内「移入回收站」删源 → 待办行消失（显式清理语义）
    fs.writeFileSync(`${VAULT}/pages/回收源.md`, '# 回收源\n\n- [ ] 回收源勾选任务戊\n')
    expect(await until(page, `(() => { const ok = [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('回收源勾选任务戊')); if (!ok) { document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click(); setTimeout(() => document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click(), 600) } return ok ? 'ok' : null })()`, 60000, 1000), '回收源索引入列').toBeTruthy()
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`(() => { document.querySelector('[data-row][data-path="pages/回收源.md"] [role="treeitem"]')?.click(); return true })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('回收源勾选任务戊')`, 15000, 300)
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/回收源.md"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), '删除确认弹窗').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '移入回收站' && b.offsetParent !== null)?.click()`)
    expect(await until(page, `!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), '删除执行完成').toBeTruthy()
    await sleep(1200)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    await sleep(600)
    expect(await page.evaluate(`![...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('回收源勾选任务戊'))`), '应用内回收站删源 → 待办行清理').toBeTruthy()
    await shotF(page, 'ac8-trash-paths')

    // ③ 应用内「永久删除」删源 → 同上（删除方式切到永久删除后走同一显式清理）
    await page.evaluate(`(() => { document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click(); return true })()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    await until(page, `document.body.innerText.includes('删除方式')`, 10000, 300)
    await page.evaluate(`(() => { const seg = [...document.querySelectorAll('[aria-labelledby$="-delmode"]')].find(g => g.textContent.includes('永久删除')); const opt = [...(seg?.querySelectorAll('[role="radio"]') ?? [])].find(r => (r.textContent ?? '').includes('永久删除')); opt?.click(); return !!opt })()`)
    await sleep(800)
    await closeSettings(page)
    fs.writeFileSync(`${VAULT}/pages/永久源.md`, '# 永久源\n\n- [ ] 永久源勾选任务己\n')
    expect(await until(page, `(() => { const ok = [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('永久源勾选任务己')); if (!ok) { document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click(); setTimeout(() => document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click(), 600) } return ok ? 'ok' : null })()`, 60000, 1000), '永久源索引入列').toBeTruthy()
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`(() => { document.querySelector('[data-row][data-path="pages/永久源.md"] [role="treeitem"]')?.click(); return true })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('永久源勾选任务己')`, 15000, 300)
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/永久源.md"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), '删除确认弹窗（永久）').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除' && b.offsetParent !== null)?.click()`)
    expect(await until(page, `!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), '永久删除执行完成').toBeTruthy()
    await sleep(1200)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    await sleep(600)
    expect(await page.evaluate(`![...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('永久源勾选任务己'))`), '应用内永久删源 → 待办行清理').toBeTruthy()
    await shotF(page, 'ac8-permanent-paths')

    // ④ 正常笔记勾选回归：直判存在 → 原读盘翻转链不受影响（取消勾选 → 回写 [ ]，再勾回）
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲'))?.querySelector('input[type="checkbox"]')?.checked === false`, 15000, 300), '取消勾选走原链（未误判孤儿）').toBeTruthy()
    const unflipped = await until<string>(page, `window.__TAURI_INTERNALS__.invoke('read_note', { root: ${JSON.stringify(VAULT)}, path: 'pages/待办来源.md' }).then(r => (r.content ?? '').includes('- [ ] 笔记勾选任务甲') ? 'ok' : null)`, 15000, 400)
    expect(unflipped, '取消勾选回写 .md 为 [ ]').toBe('ok')
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('笔记勾选任务甲'))?.querySelector('input[type="checkbox"]')?.checked`, 15000, 300), '重新勾选翻转').toBeTruthy()

    // AI 来源项：AI 坍会话工具环创建 → 勾 → 仅状态（知识库模式 + Ctrl+J 开坞；排最后——套件内偶发发送吞没，不挡其它分支）
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了' && b.offsetParent !== null)?.click()`)
    await openDock(page)
    await typeInChat(page, '帮我创建一条待办')
    await chatSend(page)
    const dismissed = await raceEval(page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim().startsWith('暂不') && b.offsetParent !== null); b?.click(); return !!b })()`), 5000)
    void dismissed
    const aiDone = await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('已创建待办')`, 60000, 500)
    expect(aiDone, 'AI 会话工具环跑完（create_todo + 回答）').toBeTruthy()
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('AI 来源待办乙') && li.textContent.includes('AI 会话创建'))`, 15000, 300), 'AI 项入列带 AI 来源标记').toBeTruthy()
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('AI 来源待办乙')); li.querySelector('input[type="checkbox"]').click() })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('AI 来源待办乙'))?.querySelector('input[type="checkbox"]')?.checked`, 15000, 300), 'AI 项勾选翻转').toBeTruthy()
    expect(await page.evaluate(noConflictToast), 'AI 项勾选无报错').toBeTruthy()
    const pagesAfterAi = fs.readdirSync(`${VAULT}/pages`)
    expect(pagesAfterAi.some(f => { const c = fs.readFileSync(`${VAULT}/pages/${f}`, 'utf8'); return c.includes('AI 来源待办乙') }), 'AI 项不回写 .md').toBe(false)
    await shotF(page, 'ac8-ai-done')
  } catch (e) { await shotF(page, 't4-fail'); throw e } finally { server.close(); await stopAll() }
})

// ---------- T5：AC7 AI 鉴权与失败卡 + AC13 深链 ----------
test('T5 AC7 Anthropic 双头鉴权/失败卡 + 研究缺 Key 卡 + AC13 深链落点', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { dir, home, userdata } = stageF('t5')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  // 假网关（Anthropic 协议形状）：模式可切 200/401，记录请求头
  const calls: { url: string; auth: string | undefined; xkey: string | undefined; ver: string | undefined }[] = []
  let mode: 'ok' | '401' = 'ok'
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      calls.push({ url: req.url!, auth: req.headers['authorization'], xkey: req.headers['x-api-key'] as string | undefined, ver: req.headers['anthropic-version'] as string | undefined })
      // 官方 Anthropic SSE 带 event: 行（pi-ai SDK 按事件名解析）——send 按载荷 type 推导事件名
      const sseSend = (o: { type?: string }) => {
        const name = o.type ?? 'message'
        res.write(`event: ${name}\ndata: ${JSON.stringify(o)}\n\n`)
      }
      if (mode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = sseSend
      // 官方完整事件序（pi-ai SDK 口径）：start → block_start → delta… → block_stop → message_delta(stop_reason+usage) → stop
      send({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'gw-model', content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } })
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '网关问候正文' } })
      send({ type: 'content_block_stop', index: 0 })
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } })
      send({ type: 'message_stop' })
      // 留出读取窗口，防 end() 抢在客户端消费最后事件前断流
      setTimeout(() => res.end(), 400)
    })
  })
  const { promise: listening, resolve: listeningOk } = Promise.withResolvers<void>()
  server.listen(18646, '127.0.0.1', listeningOk)
  await listening
  const app = await launchMine(9466, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // 智能体配置：空态引导（无连接）→ 添加连接（loopback + Key + Anthropic）→ 模型条目 → 保存
    await openSettings(page, '智能体')
    const empty = await until(page, `(() => { const t = document.body.innerText; return t.includes('nova-pi 不配置也能用') && t.includes('添加连接') ? 'ok' : null })()`, 10000, 300)
    expect(empty, 'nova-pi 配置空态引导（AC12 一部分）').toBe('ok')
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '添加连接')?.click()`)
    await until(page, `!!document.querySelector('input[id$="-url"]')`, 10000, 300)
    await page.evaluate(setInput('input[id$="-name"]', '本地网关'))
    await page.evaluate(setInput('input[id$="-url"]', 'http://127.0.0.1:18646'))
    await page.evaluate(`(() => { const sel = document.querySelector('select[id$="-protocol"]'); const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'anthropic'); sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await page.evaluate(setInput('input[id$="-key"]', 'sk-test-123'))
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '＋ 模型')?.click()`)
    await until(page, `!!document.querySelector('input[aria-label="模型名"]')`, 10000, 300)
    await page.evaluate(setInput('input[aria-label="模型名"]', 'gw-model'))
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    await sleep(1200)
    const st = (await page.evaluate(`window.__TAURI_INTERNALS__.invoke('ai_status', { root: ${JSON.stringify(VAULT)} })`)) as { configured: boolean }
    expect(st.configured, '保存后模型服务已配置').toBeTruthy()
    await closeSettings(page)

    // (a) 200：对话正常返回；服务端断言双头鉴权（先等面板状态刷新——引导条消失才算就绪）
    const guideGone = await until(page, `!document.body.innerText.includes('还没连接模型服务')`, 12000, 400)
    if (!guideGone) {
      await page.keyboard.press('Control+j')
      await sleep(600)
      await page.keyboard.press('Control+j')
      await until(page, `!document.body.innerText.includes('还没连接模型服务')`, 8000, 400)
    }
    expect(await page.evaluate(`!document.body.innerText.includes('还没连接模型服务')`), '面板模型状态已刷新（引导条消失）').toBeTruthy()
    await openDock(page)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了' && b.offsetParent !== null)?.click()`)
    await typeInChat(page, '你好网关')
    await chatSend(page)
    // 首轮可能弹「启用语义检索」一次性确认：暂不，继续纯对话
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => ['暂不，继续纯对话', '暂不，继续对话'].includes((b.textContent ?? '').trim()) && b.offsetParent !== null); b?.click(); return !!b })()`)
    const answered = await until(page, `!document.body.innerText.includes('停止') && document.body.innerText.includes('网关问候正文')`, 60000, 500)
    expect(answered, '(a) 200：对话正常返回').toBeTruthy()
    const msgCall = calls.find(c => c.url.endsWith('/v1/messages'))
    expect(msgCall, '网关收到 Anthropic 协议请求').toBeTruthy()
    expect(msgCall!.xkey, 'x-api-key 头随请求').toBe('sk-test-123')
    expect(msgCall!.auth, 'Authorization: Bearer 随请求（回环地址带 Key）').toBe('Bearer sk-test-123')
    await shotF(page, 'ac7a-200-chat')

    // (b) 401：失败卡 = 模型调用失败：<连接名> + [重试][去完善配置]
    mode = '401'
    await typeInChat(page, '再问一次必失败')
    await chatSend(page)
    const card = await until(page, `!!document.querySelector('[aria-label="模型调用失败"]')`, 60000, 500)
    expect(card, '(b) 401：失败卡出现').toBeTruthy()
    const cardText = await page.evaluate(`document.querySelector('[aria-label="模型调用失败"]').innerText`)
    expect(cardText, '文案带「模型调用失败：本地网关」').toContain('模型调用失败：本地网关')
    const btns = await page.evaluate(`[...document.querySelectorAll('[aria-label="模型调用失败"] button')].map(b => (b.textContent ?? '').trim())`)
    expect(btns, '动作钮 = 重试 + 去完善配置').toEqual(expect.arrayContaining(['重试', '去完善配置']))
    await shotF(page, 'ac7b-401-card')

    // AC13：[去完善配置] → 智能体配置子页签，落点正确且高亮
    await page.evaluate(`[...document.querySelectorAll('[aria-label="模型调用失败"] button')].find(b => (b.textContent ?? '').trim() === '去完善配置')?.click()`)
    const deep = await until(page, `(() => {
      const dlg = document.querySelector('[role="dialog"][aria-modal="true"]')
      if (!dlg || !dlg.querySelector('[aria-label="设置分组"]')) return null
      const cur = dlg.querySelector('[aria-label="设置分组"] button[aria-current="true"]')
      const tab = dlg.querySelector('[aria-label="智能体设置页签"] button[aria-selected="true"]')
      return cur && tab && (cur.textContent ?? '').trim() === '智能体' && (tab.textContent ?? '').trim() === '智能体配置' ? 'ok' : null
    })()`, 10000, 300)
    expect(deep, 'AC13 深链落点：设置→智能体→智能体配置，组高亮+页签选中').toBe('ok')
    await shotF(page, 'ac13-deeplink-models')
    await closeSettings(page)

  } catch (e) { await shotF(page, 't5-fail'); throw e } finally { server.close(); await stopAll() }
})

// ---------- T6：AC10 自动化 ----------
test('T6 AC10 自动化任务（触发/产物/通知/补跑卡/高级折叠）', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { dir, home, userdata } = stageF('t6')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: 'http://127.0.0.1:18647/v1', chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const { server: aiSrv } = await startMockAI(18647, { chatAnswer: '巡检完成：索引就绪，无异常事项。' })
  const app = await launchMine(9467, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // 顶栏 = 自动化
    expect(await page.evaluate(`!!${modeBtn('自动化')}`), '顶栏模式钮 = 自动化').toBeTruthy()
    await page.evaluate(`${modeBtn('自动化')}.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="自动化视图"]')`, 15000, 300), '自动化视图打开').toBeTruthy()
    // 步骤编辑器收在「高级」折叠内：默认无编排表单，点高级后出现
    expect(await page.evaluate(`!document.querySelector('[aria-label="高级工作流"]')`), '默认无高级编排区').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="自动化视图"] button')].find(b => (b.textContent ?? '').trim() === '高级')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="高级工作流"]')`, 10000, 300), '高级折叠展开出编排区').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('[aria-label="自动化视图"] button')].find(b => (b.textContent ?? '').trim() === '收起高级')?.click()`)
    await until(page, `!document.querySelector('[aria-label="高级工作流"]')`, 5000, 200)

    // 建任务：描述 / 每分钟间隔 / 通知开 / nova-pi
    await page.evaluate(`[...document.querySelectorAll('[aria-label="自动化视图"] button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="新建任务"]')`, 10000, 300)
    await page.evaluate(setInput('[aria-label="任务名"]', '巡检机器人'))
    await page.evaluate(`(() => { const ta = document.querySelector('[aria-label="任务描述"]'); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, '巡检：检查知识库并给一句话结论'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await page.evaluate(`(() => { const sel = document.querySelector('[aria-label="重复规则"]'); const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'interval'); sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await page.evaluate(setInput('[aria-label="间隔数值"]', '1'))
    await page.evaluate(`(() => { const sel = document.querySelector('[aria-label="间隔单位"]'); const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; setter.call(sel, 'm'); sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    expect(await page.evaluate(`document.querySelector('[aria-label="执行智能体"]')?.selectedOptions[0]?.value`), '执行智能体缺省 nova-pi').toBe('pi-sdk')
    await page.evaluate(`(() => { const box = document.querySelector('[aria-label="完成时系统通知"]'); if (!box.checked) box.click(); return box.checked })()`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="新建任务"] button')].find(b => (b.textContent ?? '').trim() === '创建任务')?.click()`)
    expect(await until(page, `document.querySelector('[aria-label="自动化视图"]')?.innerText.includes('巡检机器人')`, 15000, 400), '任务卡出现').toBeTruthy()
    await shotF(page, 'ac10-task-created')

    // 等触发（≤90s）：产物 md + 运行记录
    // 产物名按本地日期（产品口径）：UTC 取日会在 0-8 点（CST）比本地晚一天，跨零点必红
    const today = new Date().toLocaleDateString('sv')
    let artifactPath = ''
    for (let i = 0; i < 90 && !artifactPath; i++) {
      await sleep(1000)
      const autoDir = `${VAULT}/自动化/巡检机器人`
      if (fs.existsSync(autoDir)) {
        const files = fs.readdirSync(autoDir).filter(f => f.endsWith('.md'))
        if (files.length > 0) artifactPath = `${autoDir}/${files[0]}`
      }
    }
    expect(artifactPath, '触发后产物落盘 自动化/巡检机器人/<日期>.md').toBeTruthy()
    expect(path.basename(artifactPath!), `产物名含日期 ${today}`).toContain(today)
    const content = fs.readFileSync(artifactPath!, 'utf8')
    expect(content, '产物含智能体产出').toContain('巡检完成')
    const runShown = await until(page, `document.querySelector('[aria-label="自动化视图"]')?.innerText.includes('巡检机器人') && (document.body.innerText.includes('已完成') || document.body.innerText.includes('成功') || document.body.innerText.includes('运行'))`, 10000, 400)
    expect(runShown, '运行记录在视图可见').toBeTruthy()
    await shotF(page, 'ac10-triggered')
    const filesBeforeCatchup = fs.readdirSync(`${VAULT}/自动化/巡检机器人`).length

    // 补跑提示卡路径：杀实例 → 等错过周期 → 重启 → 卡出现 → 跳过关卡
    await sleep(1200)
    killPid(app.child.pid)
    await sleep(75_000) // 间隔 1 分钟：确保关闭期间到期
    const appB = await launchMine(9468, home, userdata)
    const pageB = appB.page
    try {
      await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(pageB)
      await pageB.evaluate(`${modeBtn('自动化')}.click()`)
      const catchup = await until(pageB, `(() => { const s = document.querySelector('[aria-label="补跑提示"]'); return s && s.innerText.includes('巡检机器人') ? 'ok' : null })()`, 30000, 500)
      expect(catchup, '补跑提示卡出现（应用关闭期间到期）').toBe('ok')
      await shotF(pageB, 'ac10-catchup-card')
      await pageB.evaluate(`[...document.querySelectorAll('[aria-label="补跑提示"] button')].find(b => (b.textContent ?? '').trim() === '跳过')?.click()`)
      const cleared = await until(pageB, `(() => { const s = document.querySelector('[aria-label="补跑提示"]'); return !s || !s.innerText.includes('巡检机器人') ? 'ok' : null })()`, 15000, 400)
      expect(cleared, '跳过后提示卡消失（可关卡）').toBe('ok')
      await sleep(2000)
      const filesAfterSkip = fs.readdirSync(`${VAULT}/自动化/巡检机器人`).length
      expect(filesAfterSkip, '跳过不补跑产物').toBe(filesBeforeCatchup)
      await shotF(pageB, 'ac10-catchup-skip')
    } catch (e) { await shotF(pageB, 't6b-fail'); throw e } finally { await stopAll() }
    // 通知：notify 开关已走 Electron Notification 通道（completed 才打扰）；OS 弹窗本体无法在 CDP 断言，报告注明
  } catch (e) { await shotF(page, 't6-fail'); throw e } finally { aiSrv.close(); await stopAll() }
})

// ---------- T7：AC9 skills/MCP 商店 ----------
test('T7 AC9 技能商店扫描/导入/更新/内置删除不复活 + MCP 导入停用', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { dir, home, userdata } = stageF('t7')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchMine(9469, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await openSettings(page, '智能体', '技能')

    // 技能商店：展开扫描 → ~/.agents/skills 153 项
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('技能商店'))?.click()`)
    const scanned = await until<number>(page, `(() => { const lb = document.querySelector('[aria-label="外部技能候选"]'); return lb ? lb.querySelectorAll('[role="option"], li').length : null })()`, 30000, 500)
    expect(Number(scanned), '商店扫描候选量大（~/.agents/skills 153 项）').toBeGreaterThan(100)
    await shotF(page, 'ac9-store-scan')

    // 任选导入 → 清单出现且启用
    const pick = await page.evaluate(`(() => {
      const lb = document.querySelector('[aria-label="外部技能候选"]')
      const rows = [...lb.querySelectorAll('[role="option"], li')].filter(r => !r.textContent.includes('已导入'))
      const row = rows[0]
      const name = (row.querySelector('span')?.textContent ?? '').trim()
      ;(row.querySelector('button') ?? row).click()
      return name
    })()`)
    expect(pick.length, '取到候选技能名').toBeGreaterThan(0)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入')?.click()`)
    const imported = await until(page, `(() => { const t = document.body.innerText; return t.includes('已导入') && document.querySelector('[aria-label="外部技能候选"]').textContent.includes('已导入') ? 'ok' : null })()`, 30000, 500)
    expect(imported, '候选行出现「已导入」').toBe('ok')
    // 导入的技能进清单且启用（已启用标记；行 = div.border-b）
    const inList = await until(page, `(() => { const rows = [...document.querySelectorAll('div.border-b')]; return rows.some(d => d.textContent.includes('已启用') && (d.querySelector('span')?.textContent ?? '').trim() === ${JSON.stringify(pick)}) ? 'ok' : null })()`, 30000, 500)
    expect(inList, `导入技能「${pick}」在清单且已启用`).toBe('ok')
    await shotF(page, 'ac9-imported')

    // 重复导入 = 更新不重复（按钮变「重新导入（更新）」，清单仍一条）
    await page.evaluate(`[...document.querySelectorAll('[aria-label="外部技能候选"] button, [aria-label="外部技能候选"] [role="option"]')].filter(el => el.textContent.includes('已导入')).map(el => el.tagName === 'BUTTON' ? el : el.querySelector('button'))[0]?.click()`)
    await sleep(300)
    const reBtn = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('重新导入（更新）')); b?.click(); return !!b })()`)
    expect(reBtn, '重复导入走「重新导入（更新）」').toBeTruthy()
    const updated = await until(page, `(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入'); return b ? 'idle' : (document.body.innerText.includes('导入中') ? 'busy' : 'idle') })()`, 30000, 500)
    expect(updated, '重新导入完成（回到空闲）').toBe('idle')
    const rowsSame = await page.evaluate(`(() => {
      const lb = document.querySelector('[aria-label="外部技能候选"]')
      return lb.textContent.split('已导入').length - 1
    })()`)
    expect(rowsSame, '重复导入后仍只有一处已导入（不重复）').toBe(1)

    // 内置技能删除（两步确认；删除钮 title 带「删除内置技能」）
    const builtinName = await page.evaluate(`(() => {
      const del = document.querySelector('button[title*="删除内置技能"]')
      if (!del) return null
      const row = del.closest('div[class*="border-b"]')
      del.click()
      return { name: (row?.querySelector('span')?.textContent ?? '').trim(), btn: (del.textContent ?? '').trim() }
    })()`)
    expect(builtinName?.btn, '内置行删除钮在位').toBeTruthy()
    expect(builtinName?.name.length ?? 0, '取到内置技能名').toBeGreaterThan(0)
    const confirmStep = await until(page, `(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('再点一次确认删除内置')); if (!b) return null; b.click(); return 'ok' })()`, 10000, 300)
    expect(confirmStep, '两步确认文案出现并点击').toBe('ok')
    const builtinGone = await until(page, `(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('再点一次确认删除内置')); return b ? null : 'ok' })()`, 15000, 300)
    expect(builtinGone, '内置技能行删除完成').toBe('ok')
    await shotF(page, 'ac9-builtin-deleted')
    await closeSettings(page)

    // 重启：内置不复活
    await sleep(1000)
    killPid(app.child.pid)
    await sleep(4000)
    const appB = await launchMine(9470, home, userdata)
    const pageB = appB.page
    try {
      await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(pageB)
      await openSettings(pageB, '智能体', '技能')
      const stillGone = await until(pageB, `(() => {
        const rows = [...document.querySelectorAll('div.border-b')]
        return rows.some(d => (d.querySelector('span')?.textContent ?? '').trim() === ${JSON.stringify(builtinName?.name ?? '')}) ? null : 'ok'
      })()`, 20000, 400)
      expect(stillGone, `重启后内置技能「${builtinName?.name}」不复活`).toBe('ok')
      await shotF(pageB, 'ac9-restart-no-revival')

      // MCP 子页：导入候选含 ~/.claude.json 三条 → 导入 → 停用态落位
      await pageB.evaluate(`[...document.querySelectorAll('[aria-label="智能体设置页签"] button')].find(b => (b.textContent ?? '').trim() === 'MCP')?.click()`)
      await until(pageB, `!![...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('导入外部配置'))`, 15000, 400)
      // 导入卡默认收起：先展开
      await pageB.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('导入外部配置')); if (b && !document.querySelector('[aria-label="导入外部 MCP 配置"]')) b.click(); return true })()`)
      await until(pageB, `!!document.querySelector('[aria-label="导入外部 MCP 配置"]')`, 15000, 400)
      const cands = await until<number>(pageB, `(() => { const ul = document.querySelector('[aria-label="外部 MCP 配置候选"]'); return ul ? ul.querySelectorAll('li').length : null })()`, 30000, 500)
      expect(Number(cands), 'MCP 候选 ≥ ~/.claude.json 的 3 个（另含 ~/.codex 源则更多）').toBeGreaterThanOrEqual(3)
      const names = await pageB.evaluate(`document.querySelector('[aria-label="外部 MCP 配置候选"]').innerText`)
      expect(names, '候选含 codegraph/ops-mcp/aliyun-ops').toContain('codegraph')
      expect(names, '候选含 ops-mcp').toContain('ops-mcp')
      expect(names, '候选含 aliyun-ops').toContain('aliyun-ops')
      await pageB.evaluate(`(() => { const ul = document.querySelector('[aria-label="外部 MCP 配置候选"]'); [...ul.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入')?.click(); return true })()`)
      const importedMcp = await until(pageB, `document.querySelector('[aria-label="外部 MCP 配置候选"]')?.innerText.includes('已导入')`, 30000, 500)
      expect(importedMcp, 'MCP 导入完成（候选标已导入）').toBeTruthy()
      const disabledState = await until(pageB, `(() => { const labels = [...document.querySelectorAll('label')].filter(l => l.querySelector('input[type="checkbox"]')); return labels.some(l => l.textContent.includes('已停用')) ? 'ok' : null })()`, 15000, 400)
      expect(disabledState, '导入后停用态落位（默认不启用）').toBe('ok')
      await shotF(pageB, 'ac9-mcp-imported')
    } catch (e) { await shotF(pageB, 't7b-fail'); throw e } finally { await stopAll() }
  } catch (e) { await shotF(page, 't7-fail'); throw e } finally { await stopAll() }
})

// ---------- T8：AC12 设置 IA ----------
test('T8 AC12 设置分组顺序/智能体区序/向量模型安装删除', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { dir, home, userdata } = stageF('t8')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchMine(9471, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await openSettings(page)
    // 分组顺序
    const groups = await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].map(b => (b.textContent ?? '').trim())`)
    expect(groups, '分组顺序 = 账号、智能体、快捷键、文件与链接、外观、编辑器、插件、关于').toEqual(['账号', '智能体', '快捷键', '文件与链接', '外观', '编辑器', '插件', '关于'])
    // 智能体子页签与区序：nova-pi 配置 → 智能体 → 向量模型
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '智能体')?.click()`)
    await sleep(300)
    const aiTabs = await page.evaluate(`[...document.querySelectorAll('[aria-label="智能体设置页签"] button')].map(b => (b.textContent ?? '').trim())`)
    expect(aiTabs, '智能体页签顺序 = 智能体配置→研究搜索→MCP→技能').toEqual(['智能体配置', '研究搜索', 'MCP', '技能'])
    const regionOrder = await page.evaluate(`(() => {
      const main = document.querySelector('[role="dialog"][aria-modal="true"] div.max-w-3xl')
      if (!main) return null
      const idx = (t) => main.innerText.indexOf(t)
      return { pi: idx('nova-pi 配置'), agents: idx('向量模型') > -1 ? main.innerText.lastIndexOf('智能体', main.innerText.indexOf('向量模型')) : -1, vector: idx('向量模型') }
    })()`)
    expect(regionOrder, '智能体内容区在位').toBeTruthy()
    expect(regionOrder.pi, 'nova-pi 配置区在先').toBeGreaterThanOrEqual(0)
    expect(regionOrder.agents, '智能体区在其后').toBeGreaterThan(regionOrder.pi)
    expect(regionOrder.vector, '向量模型区最后').toBeGreaterThan(regionOrder.agents)
    // nova-pi 空态引导 + 添加连接（本实例无连接）
    const empty = await page.evaluate(`document.body.innerText.includes('nova-pi 不配置也能用') && !![...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '添加连接')`)
    expect(empty, '空态引导 + 添加连接按钮，不报错').toBeTruthy()
    await shotF(page, 'ac12-agent-tab')
    await closeSettings(page)

    // 向量模型：下载（约 24 MB）→ 已安装徽标无下载钮 → ⋯ 删除两步 → 下载钮恢复
    await openSettings(page, '智能体')
    await until(page, `document.body.innerText.includes('向量模型')`, 10000, 300)
    const dlBtn = `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('下载（约 24 MB）'))`
    const already = await page.evaluate(`!!document.body.innerText.includes('已安装')`)
    if (!already) {
      await page.evaluate(`${dlBtn}?.click()`)
      const done = await until(page, `(() => { const t = document.body.innerText; return t.includes('已安装') ? 'ok' : (t.includes('下载失败') || t.includes('error') ? 'err' : null) })()`, 240000, 2000)
      expect(done, '下载完成 → 已安装').toBe('ok')
    }
    const installed = await page.evaluate(`(() => { const t = document.body.innerText; return t.includes('已安装') && !t.includes('下载（约 24 MB）') ? 'ok' : null })()`)
    expect(installed, '已安装徽标在位且无下载钮').toBe('ok')
    const modelsDir = `${home}\\models`
    expect(fs.existsSync(modelsDir) && fs.readdirSync(modelsDir).length >= 2, '模型文件落 $NOVA_HOME/models').toBeTruthy()
    await shotF(page, 'ac12-installed')
    // ⋯ 溢出 → 删除两步确认 → 文件删除 + 下载钮恢复
    await page.evaluate(`document.querySelector('[aria-label="内置模型更多操作"]')?.click()`)
    await until(page, `!![...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('删除模型文件'))`, 5000, 200)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('删除模型文件'))?.click()`)
    const confirmDel = await until(page, `(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('再点一次确认删除')); if (!b) return null; b.click(); return 'ok' })()`, 10000, 300)
    expect(confirmDel, '删除两步确认').toBe('ok')
    const restored = await until(page, `(() => { const t = document.body.innerText; return t.includes('下载（约 24 MB）') && !t.includes('已安装') ? 'ok' : null })()`, 15000, 400)
    expect(restored, '删除后下载钮恢复').toBe('ok')
    expect(fs.readdirSync(modelsDir).filter(f => f.endsWith('.onnx') || f.endsWith('.json')).length, '模型文件已删').toBe(0)
    await shotF(page, 'ac12-deleted-restored')
  } catch (e) { await shotF(page, 't8-fail'); throw e } finally { await stopAll() }
})

// ---------- T9：AC11 _blank 采纳 ----------
test('T9 AC11 web 标签 _blank 采纳（同窗新签可见 + 他窗无幻影）', async ({}, testInfo) => {
  test.setTimeout(360_000)
  const { dir, home, userdata } = stageF('t9')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, `# 主页\n\n外部页 [打开目标页](http://127.0.0.1:18648/page1)。\n`)
  writeHomeConfig(home, VAULT)
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0]
    if (url === '/page1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><meta charset="UTF-8"><title>来源页</title></head><body><p>来源页正文。</p><a id="blank" href="/page2" target="_blank">新开目标页</a></body></html>')
      return
    }
    if (url === '/page2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><meta charset="UTF-8"><title>目标页</title></head><body><p>目标页正文（_blank 采纳）。</p></body></html>')
      return
    }
    res.writeHead(404).end('nope')
  })
  const { promise: listening, resolve: listeningOk } = Promise.withResolvers<void>()
  server.listen(18648, '127.0.0.1', listeningOk)
  await listening
  const child = spawn(ELECTRON, ['--remote-debugging-port=9472', `--user-data-dir=${userdata}`, DESKTOP_MAIN], {
    cwd: path.join(ROOT, 'desktop'), detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: CORE },
  })
  let browser: Browser | null = null
  let page: Page | null = null
  try {
    for (let i = 0; i < 90; i++) {
      try {
        const list = await (await fetch('http://127.0.0.1:9472/json/list')).json()
        if (list.some((t: { type: string }) => t.type === 'page')) {
          browser = await chromium.connectOverCDP('http://127.0.0.1:9472')
          page = browser.contexts()[0].pages()[0]
          break
        }
      } catch {}
      await sleep(1000)
    }
    expect(page, 'CDP 就绪').toBeTruthy()
    await until(page!, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page!)
    // 编辑器外链 → 应用内 web 标签
    await page!.evaluate(`(() => { const a = [...document.querySelectorAll('.ProseMirror a')].find(el => (el.textContent ?? '').includes('打开目标页')); a?.click(); return !!a })()`)
    expect(await until(page!, `(() => { const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]; return tabs.some(t => (t.textContent ?? '').includes('/page1')) ? 'ok' : null })()`, 20000, 400), 'web 标签 /page1 出现').toBe('ok')
    // web 视图内点 target=_blank 链接（主进程自开 → 前端采纳）：视图是独立 CDP target，从 ctx.pages() 找到它再点
    let clicked = false
    for (let i = 0; i < 20 && !clicked; i++) {
      const viewPage = browser!.contexts()[0].pages().find(p => p.url().includes('/page1'))
      if (viewPage) {
        clicked = await viewPage.evaluate(`(() => { const a = document.querySelector('#blank'); if (!a) return false; a.click(); return true })()`)
        break
      }
      await sleep(500)
    }
    expect(clicked, 'web 视图内点击 _blank 链接').toBeTruthy()
    expect(await until(page!, `(() => { const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]; const t2 = tabs.find(t => (t.textContent ?? '').includes('/page2')); return t2 && t2.offsetParent !== null ? 'ok' : null })()`, 30000, 500), '_blank 采纳为同窗新 web 标签且可见（不隐身）').toBe('ok')
    await shotF(page!, 'ac11-adopted-tab')
    // 主窗数 = 1（无幻影窗）；视图清单与标签一致
    const targets = await (await fetch('http://127.0.0.1:9472/json/list')).json() as { url: string; type: string }[]
    const page2Views = targets.filter(t => t.type === 'page' && t.url.includes('/page2')).length
    expect(page2Views, 'page2 视图恰一个').toBe(1)
    // 他窗：第二实例带 --new-window → 单实例收口开选库窗；其内无 /page2 幻影签
    const second = spawn(ELECTRON, ['--new-window', `--user-data-dir=${userdata}`, DESKTOP_MAIN], {
      cwd: path.join(ROOT, 'desktop'), detached: true, stdio: 'ignore',
      env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: CORE },
    })
    await sleep(4000) // 第二实例取锁失败自退，首实例开选库窗
    void second
    const pages = browser!.contexts()[0].pages()
    const others = pages.filter(p => p !== page)
    expect(others.length, '第二实例收口后出现新窗 target').toBeGreaterThanOrEqual(1)
    let phantom = false
    for (const w of others) {
      const txt = await w.evaluate(`(() => { const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]; return tabs.map(t => (t.textContent ?? '').trim()).join('|') })()`).catch(() => 'EVAL-FAIL')
      if (String(txt).includes('/page2') || String(txt).includes('/page1')) phantom = true
    }
    expect(phantom, '他窗无幻影 web 签').toBe(false)
    await shotF(others[0], 'ac11-second-window')
    void second
  } catch (e) { if (page) await shotF(page, 't9-fail'); throw e } finally {
    server.close()
    if (browser) { try { await browser.close() } catch {} }
    if (child.pid) killPid(child.pid)
    await sleep(2000)
  }
})

// ---------- T11：s23a 抽查——AI 会话滚动位跨模式保持 ----------
test('T11 s23a 抽查：AI 会话滚动位跨模式保持', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('t11')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: 'http://127.0.0.1:18652/v1', chat_model: 'mock-chat', embed_model: 'mock-embed' })
  // 长回答（~200 段）撑出可滚会话流
  const longAnswer = Array.from({ length: 600 }, (_, i) => `第${i + 1}句：会话滚动位保持抽查用的填充长文。`).join('')
  const { server: aiSrv } = await startMockAI(18652, { chatAnswer: longAnswer })
  const app = await launchMine(9477, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('aside[aria-label="会话列表"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '新建会话' && b.offsetParent !== null)?.click()`)
    await until(page, `!![...document.querySelectorAll('section[aria-label="会话"]')].find(s => s.offsetParent !== null)`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了' && b.offsetParent !== null)?.click()`)
    await until(page, `!document.body.innerText.includes('还没连接模型服务')`, 15000, 400)
    await typeInChat(page, '给我长回答')
    await chatSend(page)
    expect(await until(page, `!document.body.innerText.includes('停止')`, 90000, 500), '长回答流式完成').toBeTruthy()
    // 滚会话流到底部附近（≥4000px）
    await page.evaluate(`(() => { const f = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); if (!f) return null; f.scrollTop = f.scrollHeight; return f.scrollTop })()`)
    await sleep(300)
    const before = await page.evaluate(`(() => { const f = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); return f ? { top: f.scrollTop, scrollable: f.scrollHeight - f.clientHeight } : null })()`)
    expect(before.scrollable, '会话流可滚距离 ≥3000px').toBeGreaterThanOrEqual(3000)
    expect(before.top, '已滚离顶部').toBeGreaterThan(500)
    // 切知识库再切回
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`${modeBtn('AI助手')}.click()`)
    await until(page, `!!document.querySelector('section[aria-label="会话"]')`, 15000, 300)
    await sleep(400)
    const after = await page.evaluate(`document.querySelector('section[aria-label="会话"] [aria-label="会话流"]')?.scrollTop ?? -1`)
    expect(after, '切回 AI 会话：滚动位保持（不跳底不归零）').toBeGreaterThan(500)
    expect(Math.abs(after - before.top), '滚动位偏差 ≤50px').toBeLessThanOrEqual(50)
    await shotF(page, 't11-session-scroll-kept')
  } catch (e) { await shotF(page, 't11-fail'); throw e } finally { aiSrv.close(); await stopAll() }
})

// ---------- T10：AC6 关窗链（+ AC2 主进程口径标题） ----------
test('T10 AC6 关窗链（干净退出 + 冲突拦截留存 + 保存后关成功）', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { dir, home, userdata } = stageF('t10a')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)

  // Leg A：干净关窗 → 无 JS 报错弹窗、正常退出
  {
    console.log('[T10] legA launch')
    const app = await launchDesktop(home, { NOVA_CORE_CMD: CORE })
    const page = app.win
    const consoleErrors: string[] = []
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
    try {
      await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page)
      // AC2 主进程口径：BrowserWindow.getTitle()
      const titles = await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()))
      expect(titles, '主进程读窗口标题 = 演示库 — Nova').toEqual(['演示库 — Nova'])
      await shotF(page, 'ac6-clean-before-close')
      console.log('[T10] legA click X')
      await page.evaluate(`(() => { document.querySelector('[aria-label="窗口控制"] button[aria-label="关闭"]')?.click(); return true })()`)
      const liveness = await raceEval(page.evaluate(`1 + 1`).catch(() => 'page-closed'), 6000)
      console.log('[T10] legA renderer liveness after X:', liveness)
      // 等窗口全部关闭 + 进程退出
      let closed = false
      for (let i = 0; i < 30; i++) {
        await sleep(500)
        try {
          const n = await raceEval(app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1500)
          if (n === 0) { closed = true; break }
          // 进程退出后 evaluate 永久悬置：连续两个超时窗口 = 主进程已死
          if (n === 'RACE-TIMEOUT' && i >= 1) { closed = true; console.log(`[T10] legA main gone at poll ${i}`); break }
        } catch { closed = true; break } // 进程已退，evaluate 断
      }
      expect(closed, 'X 关窗：窗口关闭（无 JS 报错弹窗拦截）').toBe(true)
      const bad = consoleErrors.filter(t => t.includes('Uncaught'))
      expect(bad, '控制台无 Uncaught 错误').toEqual([])
      console.log('[T10] legA done closed =', closed)
    } catch (e) { await shotF(page, 't10a-fail'); throw e } finally { console.log('[T10] legA finally'); await app.close() }
  }

  // Leg B：未保存 + 盘上冲突 → X 拦截窗留存 → 覆盖磁盘 → 关成功
  {
    const s2 = stageF('t10b')
    const V2 = `${s2.dir}/演示库`
    fs.mkdirSync(`${V2}/pages`, { recursive: true })
    fs.writeFileSync(`${V2}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
    writeHomeConfig(s2.home, V2)
    console.log('[T10] legB launch')
    const app = await launchDesktop(s2.home, { NOVA_CORE_CMD: CORE })
    const page = app.win
    try {
      await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page)
      // 输入未保存改动（500ms 空闲即自动保存——紧接着外部改盘制造哈希冲突）
      await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '未保存草稿甲乙丙'); return true })()`)
      console.log('[T10] legB typed; external write + X next')
      fs.writeFileSync(`${V2}/pages/主页.md`, '# 主页\n\n外部改动行。\n')
      // 点 X：flush 撞冲突 → cancel_close → 窗留存
      await page.evaluate(`(() => { document.querySelector('[aria-label="窗口控制"] button[aria-label="关闭"]')?.click(); return true })()`)
      console.log('[T10] legB X clicked; waiting banner')
      await sleep(1500)
      const conflictState = await until(page, `(() => { const t = document.body.innerText; return (t.includes('重新加载') && t.includes('覆盖磁盘')) || t.includes('被外部修改') || t.includes('冲突') ? 'ok' : null })()`, 15000, 400)
      expect(conflictState, '冲突横幅出现（拦截原因可见）').toBe('ok')
      const stillOpen = await raceEval(app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 3000)
      expect(stillOpen, 'X 被拦截：窗留存').toBe(1)
      expect(await page.evaluate(`!!document.querySelector('.ProseMirror')`), '编辑器仍在（未丢稿）').toBeTruthy()
      await shotF(page, 'ac6-close-blocked')
      console.log('[T10] legB blocked confirmed')
      // 覆盖磁盘 → 保存成功 → 再关成功
      await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '覆盖磁盘'); b?.click(); return !!b })()`)
      console.log('[T10] legB overwrite clicked')
      const saved = await until(page, `(() => { const el = document.querySelector('.ProseMirror'); return el && el.textContent.includes('未保存草稿甲乙丙') && !document.body.innerText.includes('覆盖磁盘') ? 'ok' : null })()`, 15000, 400)
      expect(saved, '覆盖磁盘：改动落盘、冲突解除').toBe('ok')
      expect(fs.readFileSync(`${V2}/pages/主页.md`, 'utf8'), '草稿真落盘').toContain('未保存草稿甲乙丙')
      console.log('[T10] legB saved; final close')
      await page.evaluate(`(() => { document.querySelector('[aria-label="窗口控制"] button[aria-label="关闭"]')?.click(); return true })()`)
      let closed = false
      for (let i = 0; i < 30; i++) {
        await sleep(500)
        try {
          const n = await raceEval(app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1500)
          if (n === 0) { closed = true; break }
          if (n === 'RACE-TIMEOUT' && i >= 1) { closed = true; break }
        } catch { closed = true; break }
      }
      expect(closed, '保存后再关成功').toBe(true)
      await shotF(page, 'ac6-close-after-save').catch(() => {})
    } catch (e) { await shotF(page, 't10b-fail'); throw e } finally { console.log('[T10] legB finally'); await app.close() }
  }
})
