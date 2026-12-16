// UIUX 终检驱动（UiuxW7，只读产品行为 + 实拍）：隔离实例（独立 NOVA_HOME / user-data-dir / 探测的空闲 CDP 端口）。
// 产物：shots/*.png + out.json（测量与断言）。不触碰真实 Nova / 常驻 QA exe / 凭据（渠道行用停用 legacy kind，无真实 Key）。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const _pw = await import('file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js')
const chromium = _pw.chromium ?? _pw.default?.chromium

const BASE = 'D:/Projects/2070/nova/verify/run-w7uiux-1217'
const SHOTS = `${BASE}/shots`
const OUT = {}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ELECTRON = 'D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe'
const MAIN = 'D:/Projects/2070/nova/desktop/out/main/index.js'
const CORE = 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe'

fs.rmSync(`${BASE}/shots`, { recursive: true, force: true })
fs.mkdirSync(SHOTS, { recursive: true })

import net from 'node:net'
async function freePort(start) {
  for (let p = start; p < start + 40; p++) {
    const busy = await new Promise(r => {
      const s = net.connect(p, '127.0.0.1')
      s.once('connect', () => { s.destroy(); r(true) })
      s.once('error', () => r(false))
      s.setTimeout(400, () => { s.destroy(); r(false) })
    })
    if (!busy) return p
  }
  throw new Error('no free port')
}

function boot(port, dir) {
  const child = spawn(ELECTRON, [`--remote-debugging-port=${port}`, `--user-data-dir=${dir}/userdata`, MAIN], {
    cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: CORE, WEBVIEW2_USER_DATA_FOLDER: `${dir}/userdata` },
  })
  return child
}

async function connect(port) {
  let lastErr = ''
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      if (list.some(t => t.type === 'page')) return chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    } catch (e) { lastErr = String(e).slice(0, 120) }
    await sleep(700)
  }
  throw new Error(`CDP not ready: ${lastErr}`)
}

async function settle(page) {
  for (let i = 0; i < 20; i++) {
    const gone = await page.evaluate(`(() => {
      const c = document.querySelector('[aria-labelledby="nova-consent-title"]')
      if (c) { [...c.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return 'consent' }
      const ob = document.querySelector('[aria-labelledby="nova-onboard-title"]')
      if (ob) { [...ob.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '跳过')?.click(); return 'onboard' }
      const bub = document.querySelector('section[aria-label] button')
      if (bub && bub.textContent?.trim() === '知道了') { bub.click(); return 'bubble' }
      return null
    })()`)
    if (!gone) break
    await sleep(400)
  }
}

const text = sel => `document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`
const texts = sel => `[...document.querySelectorAll(${JSON.stringify(sel)})].map(n => n.innerText.trim())`

async function paletteRun(page, query, label) {
  await page.keyboard.press('Control+k')
  await sleep(300)
  await page.keyboard.type(query, { delay: 30 })
  await sleep(500)
  const items = await page.evaluate(texts('[role="option"], [role="listbox"] *'))
  const hit = await page.evaluate(`(() => {
    const el = [...document.querySelectorAll('button,[role=option]')].find(n => (n.innerText || '').includes(${JSON.stringify(label)}))
    if (!el) return null
    const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: el.innerText.trim() }
  })()`)
  return { items, hit }
}

async function dragCard(page, srcSel, dstSel, shot) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.setInterceptDrags', { enabled: true })
  const s = await page.locator(srcSel).boundingBox()
  const d = await page.locator(dstSel).boundingBox()
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2)
  await page.mouse.down()
  const intercepted = await new Promise(resolve => {
    const t = setTimeout(() => resolve(null), 2500)
    cdp.once('Input.dragIntercepted', e => { clearTimeout(t); resolve(e) })
  })
  if (!intercepted) {
    await page.mouse.up().catch(() => {})
    await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => {})
    return { intercepted: false }
  }
  const data = intercepted.data
  const dx = d.x + 40, dy = d.y + 20
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', data, x: dx, y: dy })
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', data, x: dx, y: dy })
  await page.waitForTimeout(300)
  await page.screenshot({ path: shot })
  await cdp.send('Input.dispatchDragEvent', { type: 'drop', data, x: dx, y: dy })
  await page.mouse.up().catch(() => {})
  await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => {})
  return { intercepted: true }
}

// ---------- 场景 A：三项目（active 高优含全状态任务 / paused / done 折叠）+ 遗留渠道 ----------
const dir = `${BASE}/run1`
fs.rmSync(dir, { recursive: true, force: true })
for (const d of [`${dir}/home`, `${dir}/userdata`, `${dir}/vault/projects`, `${dir}/vault/pages`]) fs.mkdirSync(d, { recursive: true })

fs.writeFileSync(`${dir}/vault/projects/发射系统重构.md`, [
  '---', 'type: project', 'status: active', 'priority: high', 'start: 2026-12-10', 'due: 2026-12-31', 'tags: []', 'repo: D:/code/nova-index', '---', '',
  '# 发射系统重构', '', '把读取路径迁到增量索引上，压平百万行库的冷启动。', '',
  '## 文档', '', '- [[pages/索引方案]]', '',
  '## 任务', '',
  '- [ ] 重建冷启动基准 @2026-12-10 @重要 @紧急',
  '- [x] 清点五表迁移面 @done:2026-12-14',
  '- [x] 弃用旧日历视图 @取消',
  '- [ ] 冻结读写契约 @doing',
  '  - [ ] 补 FTS NOT 用例 @doing',
  '- [ ] 预研分片策略 @2026-12-28', '',
  '## 记录', '',
  '- 2026-12-16 项目创建',
  '- 2026-12-16 决策：先做增量索引，再谈分片',
  '- 2026-12-17 基准报告归档', '',
].join('\n'))
fs.writeFileSync(`${dir}/vault/projects/官网改版.md`, [
  '---', 'type: project', 'status: paused', 'priority: medium', 'start: ', 'due: 2026-12-25', 'tags: []', 'repo: ', '---', '',
  '# 官网改版', '', '官网与文档站统一改版。', '', '## 任务', '', '- [ ] 首页文案定稿 @doing', '', '## 记录', '', '- 2026-12-15 立项', '',
].join('\n'))
fs.writeFileSync(`${dir}/vault/projects/旧库整理.md`, [
  '---', 'type: project', 'status: done', 'priority: low', 'start: ', 'due: ', 'tags: []', 'repo: ', '---', '',
  '# 旧库整理', '', '已完成的历史库清理。', '', '## 任务', '', '- [x] 导出全库备份 @done:2026-12-08', '', '## 记录', '', '- 2026-12-08 完成', '',
].join('\n'))
fs.writeFileSync(`${dir}/vault/pages/索引方案.md`, '# 索引方案\n\n增量索引设计要点。\n')
fs.writeFileSync(`${dir}/vault/pages/发布清单.md`, '# 发布清单\n\n发布前逐项核对。\n')
fs.writeFileSync(`${dir}/vault/pages/会议纪要.md`, '# 会议纪要\n\n12 月第 3 周例会。\n')
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({
  last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault',
  channels: [{ id: 'ch1', kind: 'mp', name: '老公众号', enabled: false, created_at: 1765000000, last_active_at: 1765600000 }],
}))

const pidList = await new Promise(r => {
  const p = spawn('powershell', ['-c', '(Get-Process electron,nova-core -ErrorAction SilentlyContinue).Id'])
  let s = ''
  p.stdout.on('data', d => { s += d })
  p.on('close', () => r(s.trim().split(/\s+/).filter(Boolean)))
})
for (const pid of pidList) spawn('taskkill', ['/F', '/T', '/PID', pid], { stdio: 'ignore' })
await sleep(1500)
const portA = await freePort(9461)
const childA = boot(portA, dir)
const browserA = await connect(portA)
const page = browserA.contexts()[0].pages()[0]
await page.setViewportSize({ width: 1440, height: 900 })
await sleep(2500)
await settle(page)

try {
  // ---- 主页（8 卡 + 项目卡直达）：首启落知识库模式，经模式栏「主页」进 ----
  await page.click('[aria-label="主页"]')
  await page.waitForSelector('[aria-label="主页视图"]', { timeout: 15000 })
  await settle(page)
  await sleep(600)
  OUT.homeCards = await page.evaluate(texts('[aria-label="主页视图"] h3, [aria-label="主页视图"] [class*="text-label"]'))
  OUT.homeCardTitles = await page.evaluate(`(() => {
    const grid = document.querySelector('[aria-label="主页视图"] .grid')
    if (!grid) return null
    return [...grid.children].map(c => c.querySelector('p,h3,[class*=label]')?.innerText ?? c.innerText.slice(0, 40))
  })()`)
  OUT.projectsCardRow = await page.evaluate(text('[aria-label="打开项目发射系统重构"]'))
  await page.screenshot({ path: `${SHOTS}/01-home-cards.png` })

  const t0 = Date.now()
  await page.click('[aria-label="打开项目发射系统重构"]')
  await page.waitForSelector('[aria-label="项目详情"]', { timeout: 8000 })
  OUT.clickToDetailMs = Date.now() - t0
  await sleep(500)
  await page.screenshot({ path: `${SHOTS}/02-detail-header.png` })

  // ---- 看板 ----
  OUT.kanbanCols = await page.evaluate(`(() => {
    const cols = [...document.querySelectorAll('[aria-label="看板"] > div[data-status]')]
    return cols.map(c => ({ status: c.dataset.status, cards: [...c.querySelectorAll('[data-task]')].map(n => n.innerText.replace(/\\n/g, ' | ').slice(0, 80)), hint: c.innerText.includes('拖任务到这里') }))
  })()`)
  await page.screenshot({ path: `${SHOTS}/03-kanban.png` })

  // 卡片 hover（隐藏操作浮现）
  await page.hover('[data-task="重建冷启动基准"]')
  await sleep(400)
  OUT.hoverOps = await page.evaluate(`(() => {
    const card = document.querySelector('[data-task="重建冷启动基准"]')
    return [...card.querySelectorAll('button')].map(b => ({ t: b.innerText.trim(), visible: getComputedStyle(b).opacity }))
  })()`)
  await page.screenshot({ path: `${SHOTS}/04-kanban-card-hover.png` })

  // 拖拽：todo「预研分片策略」→ doing 列（先截反馈，再落）
  const drag = await dragCard(page, '[data-task="预研分片策略"]', '[data-status="doing"]', `${SHOTS}/05-kanban-drag-feedback.png`)
  OUT.drag = { ...drag }
  await sleep(1200)
  OUT.mdAfterDrag = fs.readFileSync(`${dir}/vault/projects/发射系统重构.md`, 'utf8').split('\n').filter(l => l.includes('预研分片策略'))
  await page.screenshot({ path: `${SHOTS}/06-kanban-after-drop.png` })

  // 甘特 / 时间线 / 文档 / AI
  await page.click('[role="tab"]:has-text("甘特")')
  await sleep(500)
  await page.screenshot({ path: `${SHOTS}/07-gantt.png` })
  await page.click('[role="tab"]:has-text("时间线")')
  await sleep(700)
  await page.screenshot({ path: `${SHOTS}/08-timeline.png` })
  await page.click('button:has-text("记决策")')
  await sleep(300)
  await page.keyboard.type('甘特条先按天粒度，周粒度后置')
  await sleep(200)
  await page.click('button:has-text("记录")')
  await sleep(700)
  OUT.timelineAfterDecision = await page.evaluate(text('[aria-label="时间线"]')).then(s => s.slice(0, 400))
  await page.screenshot({ path: `${SHOTS}/09-timeline-decision.png` })
  await page.click('[role="tab"]:has-text("文档")')
  await sleep(600)
  await page.screenshot({ path: `${SHOTS}/10-docs.png` })
  await page.click('[role="tab"]:has-text("AI 助手")')
  await sleep(500)
  await page.screenshot({ path: `${SHOTS}/11-ai-assistant.png` })

  // ---- 回列表：折叠区 + 新建行 ----
  await page.click('button:has-text("项目列表")')
  await sleep(600)
  await page.click('button:has-text("已完成与归档")')
  await sleep(400)
  OUT.listRows = await page.evaluate(texts('[aria-label="项目视图"] ul button'))
  await page.screenshot({ path: `${SHOTS}/12-projects-list.png` })
  await page.fill('[aria-label="项目名称"]', '索引评审材料')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[aria-label="项目详情"]', { timeout: 8000 })
  await sleep(700)
  OUT.createdKanban = await page.evaluate(text('[aria-label="看板"]')).then(s => s.slice(0, 200))
  await page.screenshot({ path: `${SHOTS}/13-created-project.png` })

  // ---- 命令面板 ----
  const p1 = await paletteRun(page, '发射', '项目：发射系统重构')
  OUT.paletteProject = { items: (p1.items || []).slice(0, 12), hit: p1.hit }
  await page.screenshot({ path: `${SHOTS}/14-palette-project.png` })
  await page.keyboard.press('Escape')
  await sleep(200)
  const p2 = await paletteRun(page, '>', '打开消息通道')
  OUT.paletteCommands = (p2.items || []).filter(t => t && t.length < 40).slice(0, 20)
  OUT.paletteMsgChannelCount = (p2.items || []).filter(t => (t || '').includes('打开消息通道')).length
  await page.screenshot({ path: `${SHOTS}/15-palette-commands.png` })

  // ---- 消息通道（经面板命令直达） ----
  if (p2.hit) { await page.mouse.click(p2.hit.x, p2.hit.y); await sleep(1000) }
  await page.waitForSelector('[aria-label="消息通道视图"]', { timeout: 8000 })
  await sleep(600)
  OUT.msgRows = await page.evaluate(texts('[aria-label="渠道健康条"] > div > button'))
  await page.screenshot({ path: `${SHOTS}/16-messaging-health.png` })
  await page.click('[aria-label="健康条 飞书机器人"]')
  await sleep(500)
  await page.screenshot({ path: `${SHOTS}/17-messaging-feishu-form.png` })
  await page.click('[aria-label="健康条 公众号"]')
  await sleep(500)
  OUT.legacyPanel = await page.evaluate(text('[aria-label="公众号 配置"]')).then(s => s.slice(0, 260))
  await page.screenshot({ path: `${SHOTS}/18-messaging-legacy.png` })
  await page.click('[aria-label="健康条 飞书机器人"]')
  await sleep(300)
  OUT.archiveBefore = await page.evaluate(`!!document.querySelector('[aria-label="消息归档开关"]').checked`)
  await page.click('[aria-label="消息归档开关"]')
  await sleep(700)
  OUT.archiveAfter = await page.evaluate(`!!document.querySelector('[aria-label="消息归档开关"]').checked`)
  OUT.archiveCheckboxAccent = await page.evaluate(`getComputedStyle(document.querySelector('[aria-label="消息归档开关"]')).accentColor`)
  OUT.archiveCheckboxStyle = await page.evaluate(`(() => { const el = document.querySelector('[aria-label="消息归档开关"]'); const c = getComputedStyle(el); return { h: c.height, w: c.width, accent: c.accentColor } })()`)
  OUT.otherCheckboxStyle = await page.evaluate(`(() => { const els = [...document.querySelectorAll('input[type=checkbox]')].filter(e => e.getAttribute('aria-label') !== '消息归档开关'); if (!els.length) return null; const c = getComputedStyle(els[0]); return { label: els[0].getAttribute('aria-label'), accent: c.accentColor } })()`)
  await page.screenshot({ path: `${SHOTS}/19-messaging-archive.png` })
  OUT.inboundEmpty = await page.evaluate(text('[aria-label="还没有入站会话"]')).then(s => s.slice(0, 120))

  // ---- 设置弹窗 projects_folder 行 ----
  await page.keyboard.press('Control+,')
  await sleep(800)
  const filesGroup = await page.evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(n => (n.innerText || '').trim() === '文件与链接')
    if (b) b.click(); return !!b
  })()`)
  await sleep(600)
  OUT.filesGroupClicked = filesGroup
  OUT.settingsProjectsRow = await page.evaluate(`(() => {
    const input = document.querySelector('#\\^settings-projects, [id$="-projects"]') || [...document.querySelectorAll('input')].find(i => i.id.endsWith('-projects'))
    if (!input) return null
    const row = input.closest('[class*=flex]')?.parentElement?.parentElement ?? input.parentElement
    return { value: input.value, placeholder: input.placeholder, ariaInvalid: input.getAttribute('aria-invalid'), rowText: row.innerText.replace(/\\n/g, ' | ').slice(0, 220) }
  })()`)
  await page.fill('[id$="-projects"]', 'C:/abs/path')
  await sleep(300)
  OUT.projectsError1 = await page.evaluate(text('[id$="-projects-error"]'))
  await page.fill('[id$="-projects"]', 'a/../b')
  await sleep(300)
  OUT.projectsError2 = await page.evaluate(text('[id$="-projects-error"]'))
  await page.screenshot({ path: `${SHOTS}/20-settings-projects-invalid.png` })
  await page.fill('[id$="-projects"]', '')
  await sleep(300)
  OUT.projectsError3 = await page.evaluate(text('[id$="-projects-error"]'))
  OUT.siblingRows = await page.evaluate(`(() => {
    const input = [...document.querySelectorAll('input')].find(i => i.id.endsWith('-projects'))
    const rows = input.closest('.py-3, [class*=border-b]')?.parentElement
    return null
  })()`)
  await page.keyboard.press('Escape')
  await sleep(400)
} catch (e) {
  OUT.errorA = String(e && e.stack || e).slice(0, 900)
}
await page.screenshot({ path: `${SHOTS}/99-last-state-a.png` }).catch(() => {})
await browserA.close().catch(() => {})
try { spawn('taskkill', ['/F', '/T', '/PID', String(childA.pid)], { stdio: 'ignore' }) } catch {}
await sleep(2500)

// ---------- 场景 B：空项目空态（1 篇笔记，零项目） ----------
const dirB = `${BASE}/run2`
fs.rmSync(dirB, { recursive: true, force: true })
for (const d of [`${dirB}/home`, `${dirB}/userdata`, `${dirB}/vault/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${dirB}/vault/pages/只有一篇.md`, '# 只有一篇\n\n空项目场景。\n')
fs.writeFileSync(`${dirB}/home/settings.json`, JSON.stringify({ last_vault: `${dirB}/vault`, recent_vaults: [`${dirB}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
const portB = await freePort(9461)
const childB = boot(portB, dirB)
const browserB = await connect(portB)
const pageB = browserB.contexts()[0].pages()[0]
await pageB.setViewportSize({ width: 1440, height: 900 })
await sleep(2500)
await settle(pageB)
try {
  await pageB.click('[aria-label="主页"]')
  await pageB.waitForSelector('[aria-label="主页视图"]', { timeout: 15000 })
  await settle(pageB)
  await sleep(600)
  OUT.homeEmptyProjectsCard = await page.evaluate(text('[aria-label="主页视图"]')).then(s => s.includes('还没有活跃项目') ? s.match(/活跃项目[\s\S]{0,120}/)?.[0] : 'NO-PROJECT-CARD-TEXT')
  await pageB.screenshot({ path: `${SHOTS}/21-home-empty-projects.png` })
  const pv = await paletteRun(pageB, '>', '打开项目')
  if (pv.hit) { await pageB.mouse.click(pv.hit.x, pv.hit.y); await sleep(900) }
  await pageB.waitForSelector('[aria-label="项目视图"]', { timeout: 8000 })
  await sleep(400)
  OUT.projectsEmptyText = await pageB.evaluate(text('[aria-label="项目视图"]')).then(s => s.slice(0, 200))
  await pageB.screenshot({ path: `${SHOTS}/22-projects-empty.png` })
} catch (e) {
  OUT.errorB = String(e && e.stack || e).slice(0, 900)
}
await browserB.close().catch(() => {})
try { spawn('taskkill', ['/F', '/T', '/PID', String(childB.pid)], { stdio: 'ignore' }) } catch {}
await sleep(2000)

fs.writeFileSync(`${BASE}/out.json`, JSON.stringify(OUT, null, 1))
console.log('DONE')
console.log(JSON.stringify({ clickToDetailMs: OUT.clickToDetailMs, drag: OUT.drag, mdAfterDrag: OUT.mdAfterDrag, paletteMsgChannelCount: OUT.paletteMsgChannelCount, errors: [OUT.errorA, OUT.errorB].filter(Boolean) }, null, 1))
process.exit(0)
