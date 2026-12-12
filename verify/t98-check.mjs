// T-98 九条需修逐条复验（FinalUiux 审查清单）：气泡互抵/清单卡让位/Webhook 202/到期日 UI/
// 看板四列可达/拖拽插入线/Esc 分层/chip 渐隐/坞让位/滑杆自适应。截图落 .screenshots/t98-*.png。
// 运行：node verify/t98-check.mjs   （先 desktop pnpm build；需 D:/navo-target-qa/debug/nova-core.exe）
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const { spawn } = await import('node:child_process')

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-t98-home-'))
const vault = path.join(home, 'sample-library')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const record = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (win, name) => {
  try { await win.screenshot({ path: path.join(shots, `t98-${name}.png`), timeout: 15000 }) } catch (e) { console.log(`[shot-miss] ${name}: ${e.message?.slice(0, 120)}`) }
}

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-t98-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForLoadState('domcontentloaded')
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30000 })
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1600, 1000)
  w.center()
})
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})

// UI 正门：载入示例库
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15000 })
await win.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(3000)

// AI 配置（真回环 mock 端点，同 screenshots.mjs 口径：aiStatus 可用性探测需要可达端点，
// composer 的「发送」钮才渲染；本 mock 只应答存在性，不发真模型请求）
const AI_PORT = 18699
const mockAi = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (!req.url.includes('/chat/completions') && !req.url.includes('/models')) return res.writeHead(404).end('nope')
    res.writeHead(200, { 'content-type': req.url.includes('/models') ? 'application/json' : 'text/event-stream' })
    if (req.url.includes('/models')) return res.end(JSON.stringify({ data: [{ id: 'demo-chat' }] }))
    const reply = 'T98 mock 回复'
    for (let i = 0; i < reply.length; i += 10) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(i, i + 10) } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise(r => mockAi.listen(AI_PORT, '127.0.0.1', r))

// AI 配置：指向回环 mock
await win.evaluate(
  () =>
    window.__TAURI_INTERNALS__.invoke('get_settings').then(s =>
      window.__TAURI_INTERNALS__.invoke('set_settings', {
        settings: {
          ...s,
          ai_profiles: [
            { id: 'default', name: 'Demo', base_url: `http://127.0.0.1:18699/v1`, chat_model: 'demo-chat', embed_model: 'demo-embed', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 },
          ],
          active_profile_id: 'default',
        },
      }),
    ),
)
const invokeArgs = (cmd, args) => win.evaluate(`() => window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args ?? {})})`)
console.log('[diag] settings readback ai_profiles =', await invokeArgs('get_settings').then(v => JSON.stringify(v?.ai_profiles ?? v).slice(0, 160)).catch(e => 'ERR ' + String(e).slice(0, 80)))
const graphOpen = () => win.evaluate(() => document.querySelector('[aria-label="知识图谱"]') !== null)
const emitAgent = payload => Promise.race([
  win.evaluate(p => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'agent-task', payload: p }).catch(() => {}), payload),
  sleep(5000).then(() => console.log('[warn] emit 超时')),
])

// ---------- ① T-77 气泡互抵 + 清单卡让位 ----------
try {
  const card = win.locator('[aria-labelledby="nova-onboard-title"]')
  await card.waitFor({ state: 'visible', timeout: 8000 })
  record('① 清单卡出现', true)

  await win.getByRole('button', { name: 'AI助手' }).click()
  const bubbleAi = win.locator('section[aria-label="AI 助手"]')
  await bubbleAi.waitFor({ state: 'visible', timeout: 8000 })
  const bottomStyle = await bubbleAi.evaluate(el => getComputedStyle(el.parentElement).bottom)
  record('① AI 气泡出现且 bottom-20（避开 bottom-10 toast）', bottomStyle === '80px', `bottom=${bottomStyle}`)
  await shot(win, '01-bubble')

  // 回归主证：切视图后气泡仍在（修复前 [activePath] effect 会清掉，气泡从未出现）
  await win.getByRole('button', { name: '全局图谱（Ctrl+G）' }).click()
  const bubbleGraph = win.locator('section[aria-label="全局图谱"]')
  await bubbleGraph.waitFor({ state: 'visible', timeout: 8000 })
  record('① 切视图后新气泡出现（互抵修复）', true)

  // 清单卡/气泡在搜索弹窗开着时让位
  await win.keyboard.press('Control+KeyK')
  await win.locator('[aria-label="全局搜索"]').waitFor({ state: 'visible', timeout: 8000 })
  const cardGone = !(await card.isVisible())
  const bubbleGone = !(await bubbleGraph.isVisible())
  await shot(win, '01-modal-yield')
  await win.keyboard.press('Escape')
  await sleep(300)
  const bubbleBack = await bubbleGraph.isVisible()
  record('① 搜索开着清单卡/气泡隐藏，关掉后气泡回来', cardGone && bubbleGone && bubbleBack, `cardGone=${cardGone} bubbleGone=${bubbleGone} back=${bubbleBack}`)
} catch (e) {
  record('① 气泡互抵/让位', false, String(e).slice(0, 200))
}

// ---------- ⑨ 滑杆刻度自适应（图谱已开） ----------
const SLIDER_STEPS = [7 * 86400000, 86400000, 4 * 3600000, 3600000, 600000, 60000, 1000]
try {
  const slider = win.locator('input[aria-label="时间轴生长"]')
  await slider.waitFor({ state: 'visible', timeout: 8000 })
  const m = await slider.evaluate(el => ({ min: Number(el.min), max: Number(el.max), step: Number(el.step) }))
  const span = m.max - m.min
  const ok = span / m.step >= 8 && SLIDER_STEPS.includes(m.step)
  record('⑨ 滑杆步长自适应且 ≥8 档可用', ok, JSON.stringify(m))
  await shot(win, '09-slider')
} catch (e) {
  record('⑨ 滑杆自适应', false, String(e).slice(0, 200))
}

// ---------- ⑥ Esc 双责分层 ----------
try {
  await win.getByRole('button', { name: /^标签/ }).click()
  const menu = win.locator('[aria-label="标签筛选"]')
  await menu.waitFor({ state: 'visible', timeout: 5000 })
  await shot(win, '06-esc-menu-open')
  await win.keyboard.press('Escape')
  await sleep(250)
  const menuClosed = !(await menu.isVisible())
  const still = await graphOpen()
  record('⑥ 浮层开着 Esc 只关浮层不退图谱', menuClosed && still, `menuClosed=${menuClosed} graphStill=${still}`)
  await win.keyboard.press('Escape')
  await sleep(400)
  const gone = !(await graphOpen())
  record('⑥ 第二下 Esc 才退图谱', gone)
} catch (e) {
  record('⑥ Esc 分层', false, String(e).slice(0, 200))
}

// ---------- ⑦ chips 行渐隐（窄窗裁切场景） ----------
try {
  await win.keyboard.press('Control+KeyG')
  await sleep(1500)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 800))
  await sleep(600)
  const masked = await win.evaluate(() => {
    const root = document.querySelector('[aria-label="知识图谱"]')
    const row = root?.querySelector('.nova-no-scrollbar.mx-auto')
    if (!row) return null
    return { mask: getComputedStyle(row).webkitMaskImage || getComputedStyle(row).maskImage, clipped: row.scrollWidth > row.clientWidth + 1 }
  })
  record('⑦ 窄窗 chips 行右缘渐隐遮罩生效', !!masked && masked.clipped && String(masked.mask).includes('linear-gradient'), JSON.stringify(masked))
  await shot(win, '07-chips-fade')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000))
  await sleep(400)
} catch (e) {
  record('⑦ chips 渐隐', false, String(e).slice(0, 200))
}

// ---------- ② Webhook 202（全链：UI 建流 → loopback POST） ----------
try {
  await win.getByRole('button', { name: '定时任务' }).click()
  await sleep(500)
  await win.getByRole('button', { name: '新建工作流' }).click()
  await win.getByLabel('工作流名称').fill('T98Webhook')
  await win.getByLabel('触发方式').selectOption('webhook')
  await win.getByRole('button', { name: '保存工作流' }).click()
  await sleep(2500)
  // 诊断：hookUrl / 行渲染 / 表单残留（原始值铺开，定位 503 类问题）
  console.log('[diag] automation_webhook_info =', await invokeArgs('automation_webhook_info').then(v => JSON.stringify(v)).catch(e => 'ERR ' + String(e).slice(0, 80)))
  console.log('[diag] 自动化视图文本 =', String(await win.locator('[aria-label="自动化视图"]').textContent().catch(e => '(view missing) ' + String(e).slice(0, 60))).replace(/\s+/g, ' ').slice(0, 260))
  // URL = 行内复制钮的 title（= hookUrl）；token = 直接 nova-core stdio dispatch（页面直连 invoke 在
  // Playwright 主世界环境不可靠，sidecar 协议面才是契约本体——workflow_list 原样下发）
  // token = 直接 nova-core stdio dispatch（workflow_list 原样下发；页面直连 invoke 在 Playwright 主世界不可靠）。
  // 2026-12-13 归因批修复：p 在上轮重构中丢失定义（ReferenceError），按原设计补回 spawn。
  const p = spawn(realCore, [], { cwd: vault, env: { ...process.env, NOVA_HOME: home } })
  const token = await new Promise(resolve => {
    let buf = ''
    p.stdout.on('data', d => {
      buf += d
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1) { resolve(msg.ok ? (msg.result ?? []).find(w => w.name === 'T98Webhook')?.definition?.trigger?.token ?? '' : ''); p.kill() }
        } catch {}
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1)
    })
    p.stderr.on('data', () => {})
    p.on('exit', () => resolve(''))
    p.stdin.write(JSON.stringify({ id: 1, method: 'workflow_list', params: { root: vault } }) + '\n')
    setTimeout(() => { resolve(''); p.kill() }, 15000)
  })
  record('② 建流拿到 token 与端口', !!hookUrl && !!token, `url=${hookUrl ?? 'none'} token=${token ? 'yes' : 'no'}`)
  const hookUrlMatch = hookUrl?.match(/https?:\/\/127\.0\.0\.1:\d+\/automation\/webhook/)
  const hookUrl2 = hookUrlMatch?.[0] ?? ''
  const post = (body, withToken) =>
    new Promise(resolve => {
      const data = JSON.stringify(body)
      const u = new URL(hookUrl2)
      const req = http.request(
        { host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(withToken ? { 'x-nova-token': token } : {}) } },
        res => {
          let raw = ''
          res.on('data', c => (raw += c))
          res.on('end', () => resolve({ status: res.statusCode, body: raw }))
        },
      )
      req.on('error', e => resolve({ status: 0, body: String(e) }))
      req.end(data)
    })
  const miss = await post({ a: 1 }, false)
  const hit = await post({ hello: 'nova' }, true)
  const parsed = JSON.parse(hit.body || '{}')
  record('② 正 token → 202 {started:n}（503 修复）', hit.status === 202 && parsed.started === 1, `status=${hit.status} body=${hit.body?.slice(0, 60)}`)
  await shot(win, '02-webhook')
} catch (e) {
  record('② Webhook 全链', false, String(e).slice(0, 200))
}

// ---------- ③④⑤ 项目看板：到期日 UI / 四列可达 / 插入线 ----------
try {
  await win.getByRole('button', { name: '项目' }).click()
  await sleep(700)
  if ((await win.locator('li', { hasText: 'T98 看板项目' }).count()) === 0) {
    await win.getByRole('button', { name: '新建项目' }).click()
    await win.getByLabel('项目名称').fill('T98 看板项目')
    await win.getByRole('button', { name: '创建', exact: true }).click()
    await sleep(800)
  }
  // 建完可能已自动进详情页；还在列表页才点行进入
  if ((await win.locator('[aria-label="项目详情"]').count()) === 0) {
    await win.locator('li', { hasText: 'T98 看板项目' }).getByRole('button').first().click()
    await sleep(700)
  }
  // 建两张卡
  const newTask = win.getByPlaceholder('新任务，回车创建…')
  await newTask.fill('T98 任务甲')
  await newTask.press('Enter')
  await newTask.fill('T98 任务乙')
  await newTask.press('Enter')
  await sleep(800)

  // ④ 四列可达（1600 宽：第 4 列完整可见；704 宽：横向滚动能到）
  const kanban = win.locator('[aria-label="看板"]')
  const wide = await kanban.evaluate(el => {
    const cols = [...el.querySelectorAll('[data-status]')]
    const last = cols.at(-1).getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return { cols: cols.length, lastRight: Math.round(last.right - box.left), client: el.clientWidth, scrollable: el.scrollWidth > el.clientWidth + 1 }
  })
  record('④ 1600 宽四列齐全且第 4 列不被裁', wide.cols === 4 && wide.lastRight <= wide.client + 1, JSON.stringify(wide))
  await shot(win, '04-kanban')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(704, 900))
  await sleep(500)
  const narrow = await kanban.evaluate(el => {
    el.scrollLeft = el.scrollWidth
    const cols = [...el.querySelectorAll('[data-status]')]
    const last = cols.at(-1).getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return { scrollable: el.scrollWidth > el.clientWidth + 1, reached: Math.round(last.right) <= Math.round(box.right) + 1 }
  })
  record('④ 704 宽可横向滚到第 4 列', narrow.scrollable && narrow.reached, JSON.stringify(narrow))
  await shot(win, '04-kanban-narrow')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000))
  await sleep(500)

  // ⑤ 插入线（合成 DragEvent 驱动视觉层；React 状态落地需要帧间隙）
  const line = await win.evaluate(
    ({ mime }) =>
      new Promise(resolve => {
        const cards = [...document.querySelectorAll('[aria-label="看板"] [draggable="true"]')]
        const a = cards.find(c => c.textContent.includes('任务甲'))
        const b = cards.find(c => c.textContent.includes('任务乙'))
        if (!a || !b) return resolve({ ok: false, why: 'cards missing' })
        const dt = new DataTransfer()
        a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
        setTimeout(() => {
          b.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
          setTimeout(() => {
            const rows = [...b.parentElement.children]
            const idx = rows.findIndex(el => el.getAttribute('aria-hidden') === 'true' && el.className.includes('bg-accent'))
            resolve({ ok: idx >= 0 && rows[idx + 1] === b, idx, rows: rows.length })
          }, 120)
        }, 120)
      }),
    { mime: 'application/x-nova-task' },
  )
  record('⑤ 拖拽出现插入线且在目标卡之前', line.ok === true, JSON.stringify(line))
  await shot(win, '05-line')
  const lineGone = await win.evaluate(
    () =>
      new Promise(resolve => {
        const b = [...document.querySelectorAll('[aria-label="看板"] [draggable="true"]')].find(c => c.textContent.includes('任务乙'))
        b.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
        setTimeout(() => {
          const any = [...b.parentElement.children].some(el => el.getAttribute('aria-hidden') === 'true' && el.className.includes('bg-accent'))
          resolve(!any)
        }, 120)
      }),
  )
  record('⑤ dragend 后插入线消失', lineGone === true)

  // ③ 到期日 UI（看板卡）：＋到期 是 opacity-0 悬停件，JS click 直达（actionability 不查透明度更稳）
  const card = win.locator('[aria-label="看板"] [draggable="true"]', { hasText: '任务甲' }).first()
  await card.hover()
  await card.locator('button[aria-label^="设置到期日：T98 任务甲"]').evaluate(el => el.click())
  const input = card.locator('input[type="date"]')
  await input.waitFor({ state: 'visible', timeout: 5000 })
  await input.fill('2026-12-25')
  await sleep(900)
  const cardText = await card.textContent()
  record('③ 看板卡可设到期日并即时显示', cardText.includes('2026-12-25'), cardText.slice(0, 60))
  await shot(win, '03-due-card')

  // ③ 我的任务行
  await win.getByRole('button', { name: '项目列表' }).click()
  await sleep(600)
  const rowTitle = win.getByPlaceholder('加一条只属于你的任务…')
  await rowTitle.fill('T98 私人任务')
  await rowTitle.press('Enter')
  await sleep(800)
  const row = win.locator('li', { hasText: 'T98 私人任务' }).first()
  await row.hover()
  await row.locator('button[aria-label^="设置到期日：T98 私人任务"]').evaluate(el => el.click())
  const rowInput = row.locator('input[type="date"]')
  await rowInput.waitFor({ state: 'visible', timeout: 5000 })
  await rowInput.fill('2026-12-26')
  await sleep(900)
  record('③ 清单行可设到期日并即时显示', (await row.textContent()).includes('2026-12-26'))
  await shot(win, '03-due-row')
} catch (e) {
  record('③④⑤ 项目看板组', false, String(e).slice(0, 240))
}

// ---------- ⑧ 运行坞让位（AI 页激活） ----------
try {
  await win.getByRole('button', { name: 'AI助手' }).click()
  await sleep(600)
  console.log('[diag] ai_status =', await invokeArgs('ai_status').then(v => JSON.stringify(v).slice(0, 220)).catch(e => 'ERR ' + String(e).slice(0, 80)))
  await emitAgent({ task_id: 't98-fake', type: 'spawn', task: 'T98 坞让位验证' })
  const dock = win.locator('[aria-label="Agent 运行坞"]')
  await dock.waitFor({ state: 'visible', timeout: 8000 })
  const geo = await win.evaluate(() => {
    const d = document.querySelector('[aria-label="Agent 运行坞"]')?.getBoundingClientRect()
    const btn = [...document.querySelectorAll('button')].find(b => ['发送', '开始研究'].includes(b.textContent.trim()))
    const br = btn?.getBoundingClientRect()
    return { dockBottom: d ? Math.round(d.bottom) : null, sendTop: br ? Math.round(br.top) : null, dockStyle: d ? getComputedStyle(document.querySelector('[aria-label="Agent 运行坞"]')).bottom : null, composer: !!document.querySelector('textarea') }
  })
  record('⑧ AI 页坞让位：坞底在发送钮上方（bottom-44）', geo.sendTop !== null && geo.dockBottom !== null && geo.dockBottom <= geo.sendTop + 2 && geo.dockStyle === '176px', JSON.stringify(geo))
  await shot(win, '08-dock-lift')
  await emitAgent({ task_id: 't98-fake', type: 'killed' })
  await sleep(300)
  await win.getByRole('button', { name: '知识库', exact: true }).first().click()
  await sleep(400)
  await emitAgent({ task_id: 't98-fake2', type: 'spawn', task: 'T98 非让位验证' })
  await win.locator('[aria-label="Agent 运行坞"]').waitFor({ state: 'visible', timeout: 8000 })
  const rest = await win.evaluate(() => getComputedStyle(document.querySelector('[aria-label="Agent 运行坞"]')).bottom)
  record('⑧ 非 AI 页坞回原位 bottom-10', rest === '40px', `bottom=${rest}`)
  await emitAgent({ task_id: 't98-fake2', type: 'killed' })
} catch (e) {
  record('⑧ 运行坞让位', false, String(e).slice(0, 240))
}

// 收尾兜底：优雅关停 8s 不成就强杀（electron quit 偶发挂起曾把本脚本拖到 900s 外部超时——
// 九面断言 22:15-22:17 已跑完、close 挂死汇总未印，2026-12-12 归因批实证）；汇总先打印防丢。
const pass = results.filter(Boolean).length
console.log(`\n==== T-98 复验：${pass}/${results.length} PASS ====`)
await Promise.race([
  app.close().catch(() => {}),
  sleep(8000).then(() => {
    try { app.process().kill() } catch {}
  }),
])
mockAi.close()
process.exit(pass === results.length ? 0 : 1)
