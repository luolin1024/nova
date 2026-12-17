// T-171 UIUX 检查驱动（规则 11，只审不改）：生产壳（app/dist + desktop/out + nova-core debug sidecar）
// 四挂载面（AI 标签列表 / 坞 / 文档右面板 / 专注浮层）× 状态图标（三点呼吸/绿点）× 新会话流 × 绿点已读语义。
// 假模型：A 慢流 12s（全程 running 窗口）；B/C 快流；D 直接 500（错误态）。
import fs from 'node:fs'
import http from 'node:http'
import { execSync, spawn } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const APP = path.join(ROOT, 'app')
const RUN = path.join(ROOT, 'verify/run-uiux-t171-1218')
const PORT = { cdp: 9475, ai: 1431 }
const sleep = ms => new Promise(r => setTimeout(r, ms))
fs.rmSync(path.join(RUN, 'stage'), { recursive: true, force: true })
fs.rmSync(path.join(RUN, 'shots'), { recursive: true, force: true })
for (const d of ['shots', 'stage/home', 'stage/userdata', 'stage/vault/pages']) fs.mkdirSync(path.join(RUN, d), { recursive: true })

const V = `${RUN}/stage/vault`.replace(/\\/g, '/')
const HOME = `${RUN}/stage/home`
fs.writeFileSync(`${V}/pages/增量索引.md`, '# 增量索引\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${V}/pages/双链实践.md`, '# 双链实践\n\n双链与反链是本地知识库的基本连接。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({
  last_vault: V, recent_vaults: [V], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'UIUX 连接', base_url: `http://127.0.0.1:${PORT.ai}/v1`, api_protocol: 'openai' }],
  ai_models: [
    { id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 },
    { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 },
  ],
  active_embed_model_id: 'm2', active_chat_model_id: 'm1',
}))

// ---------- 假模型 ----------
let failNext = false
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })) }
    if (req.url.endsWith('/embeddings')) {
      const input = JSON.parse(body || '{}').input || ['']
      const vec = t => { const v = new Array(8).fill(0); for (let i = 0; i < String(t).length; i++) v[(String(t).charCodeAt(i) + i) % 8] += 1; return v }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: input.map((t, i) => ({ index: i, embedding: vec(t) })) }))
    }
    if (failNext) { failNext = false; res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: '模拟上游故障：请求失败（UIUX 错误态取样）' } })) }
    const rawQ = (JSON.parse(body || '{}').messages || []).filter(m => m.role === 'user').at(-1)?.content ?? ''
    const q = typeof rawQ === 'string' ? rawQ : Array.isArray(rawQ) ? rawQ.map(p => p?.text ?? '').join('') : String(rawQ) // nova-pi 发 content 块数组
    const answer = q.includes('A任务') || q.includes('E任务')
      ? (q.includes('E任务') ? '后台长任务演示：继续生成内容不走丢。'.repeat(60) : '增量索引只重算变化的文件，其余倒排保持原样。'.repeat(45)) // 慢流：A≈12s / E≈16s
      : q.includes('B任务') ? '双链是把笔记接进网络：先链接，后成形。'.repeat(3)
      : '版本快照在保存时落盘，可随时回看。'.repeat(3)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const step = q.includes('A任务') ? 120 : 40
    const t = setInterval(() => {
      if (i >= answer.length) {
        clearInterval(t)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n'); res.end(); return
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 10) } }] })}\n\n`)
      i += 10
    }, step)
    res.on('close', () => clearInterval(t))
  })
})
await new Promise(r => ai.listen(PORT.ai, '127.0.0.1', r))

// ---------- 生产 Electron 壳 + CDP ----------
const req = createRequire(path.join(APP, 'package.json'))
const { chromium } = req('playwright')
const electronEnv = () => ({
  ...process.env, NOVA_HOME: HOME,
  NOVA_CORE_CMD: path.join(APP, 'src-tauri/target/debug/nova-core.exe'),
})
const launch = async tag => {
  const electron = spawn(path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe'),
    [`--remote-debugging-port=${PORT.cdp}`, `--user-data-dir=${RUN}/stage/userdata`, path.join(ROOT, 'desktop/out/main/index.js')],
    { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', fs.openSync(`${RUN}/${tag}-electron.log`, 'a'), fs.openSync(`${RUN}/${tag}-electron.log`, 'a')], env: electronEnv() })
  let browser = null
  for (let i = 0; i < 90 && !browser; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT.cdp}/json/list`)).json()
      if (list.some(x => x.type === 'page')) browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT.cdp}`)
    } catch {}
    if (!browser) await sleep(1000)
  }
  return { electron, browser }
}
let { electron, browser } = await launch('r1')
if (!browser) { console.log('[FATAL] CDP 未连上'); ai.close(); process.exit(1) }
const ctx = browser.contexts()[0]
const page = ctx.pages()[0] ?? (await ctx.newPage())
const shot = (n, loc) => (loc ? page.locator(loc) : page).screenshot({ path: `${RUN}/shots/${n}.png` }).catch(() => {})
const save = () => fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(R, null, 1))
const blur = () => evl(() => document.activeElement?.blur?.()) // composer 聚焦时快捷键可能被输入框吞掉
const evl = (fn, arg) => page.evaluate(fn, arg)
const until = async (expr, ms = 20000, step = 120) => {
  const t0 = Date.now()
  for (;;) { try { if (await page.evaluate(expr)) return Date.now() - t0 } catch {} ; if (Date.now() - t0 > ms) return -1; await sleep(step) }
}
const R = {} // 结果汇总

// ---------- 打开 AI 标签 ----------
await until(`!!document.querySelector('[aria-label="工作模式"]')`, 30000)
await sleep(1000)
await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await until(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`)
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了')?.click() }) // 收起 composer 上的新手提示浮卡
await sleep(300)
await shot('01-ai-tab-fresh', 'aside[aria-label="会话列表"]')
const list = 'aside[aria-label="会话列表"]'

const typeSend = async (q, rootSel = 'section[aria-label="会话"], aside[aria-label="AI 坞"]') => {
  await evl(([q2, rootSel]) => {
    const root = [...document.querySelectorAll(rootSel)].find(t => t.offsetParent !== null)
    const ta = root && [...root.querySelectorAll('textarea')].find(t => t.offsetParent !== null)
    if (!ta) throw new Error('no composer')
    ta.focus()
    const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    st.call(ta, q2); ta.dispatchEvent(new Event('input', { bubbles: true }))
  }, [q, rootSel])
  const t0 = Date.now()
  await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)?.click() })
  for (let i = 0; i < 20; i++) { // 首问「启用语义检索」确认：点「暂不」放行
    const gone = await evl(() => {
      const d = document.querySelector('[role="dialog"]')
      const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
      if (b) { b.click(); return false }
      return !d || d.offsetParent === null
    })
    if (gone) break
    await sleep(250)
  }
  return Date.now() - t0
}
// 发送后看门狗：运行行 2.5s 内没出现 → 再清一次对话框/再点发送（首问语义检索确认可能吞掉首send）
const ensureStream = async hint => {
  const expr = `(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].some(g => g.querySelector('button')?.title?.includes('${hint}') && g.querySelector('[aria-label="运行中"]')))()`
  for (let i = 0; i < 3; i++) {
    const ok = await until(expr, 2500, 100)
    if (ok > 0) return ok
    await evl(() => {
      const d = document.querySelector('[role="dialog"]')
      const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
      if (b) { b.click(); return }
      ;[...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null)?.click()
    })
    await sleep(500)
  }
  return -1
}
const rows = () => evl(() => [...document.querySelectorAll(`${'aside[aria-label="会话列表"]'} .group`)].map(g => ({
  title: g.querySelector('button')?.title?.slice(0, 22),
  running: !!g.querySelector('[aria-label="运行中"]'),
  unread: !!g.querySelector('[aria-label="未读"]'),
})))
const icons = () => evl(() => {
  const aside = document.querySelector('aside[aria-label="会话列表"]')
  const cs = el => getComputedStyle(el)
  const probe = sel => [...aside.querySelectorAll(sel)].map(el => {
    const r = el.getBoundingClientRect()
    return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), x: +r.x.toFixed(1), bg: cs(el).backgroundColor, anim: cs(el).animationName, dur: cs(el).animationDuration, delay: cs(el).animationDelay }
  })
  return { run: probe('[aria-label="运行中"] span'), unread: probe('[aria-label="未读"]'), token: { success: cs(document.documentElement).getPropertyValue('--nova-color-success-default').trim(), accent: cs(document.documentElement).getPropertyValue('--nova-color-accent-default').trim() } }
})
const breatheSeries = () => evl(() => new Promise(res => {
  const dots = [...document.querySelectorAll('aside[aria-label="会话列表"] [aria-label="运行中"] span')]
  if (dots.length < 3) return res(null)
  const series = [[], [], []]
  const t0 = performance.now()
  const tick = () => {
    const t = performance.now() - t0
    dots.forEach((d, i) => series[i].push([+t.toFixed(0), +getComputedStyle(d).opacity]))
    if (t < 1350) requestAnimationFrame(tick)
    else res(series)
  }
  requestAnimationFrame(tick)
}))
const rowBox = title => evl(t => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes(t))
  if (!g) return null
  const btn = g.querySelector('button'); const r = g.getBoundingClientRect(); const b = btn.getBoundingClientRect()
  const span = btn.querySelector('span.min-w-0')
  return { rowH: +r.height.toFixed(1), rowW: +r.width.toFixed(1), btnPadL: +getComputedStyle(btn).paddingLeft, titleW: span ? +span.getBoundingClientRect().width.toFixed(1) : 0, truncated: span ? span.scrollWidth > span.clientWidth : false }
}, )

// ---------- 面 1a：A 慢流 → running 三点呼吸 ----------
await typeSend('A任务：讲讲增量索引原理，尽量详细')
const aRowT = await ensureStream('A任务')
console.log('[A running row]', aRowT, 'ms')
await sleep(400)
if (aRowT < 0) { R.aFailed = await evl(() => document.querySelector('section[aria-label="会话"]')?.textContent?.slice(0, 300) ?? 'no section') }
save()
R.breathe = await breatheSeries()
R.iconsRunning = await icons()
R.rowRunning = await rowBox('A任务')
await shot('02-running-dots', list)
await shot('02b-running-full')

// ---------- 面 2：＋新对话 → 新条目 + 视图切换（A 在后台跑） ----------
await evl(() => { document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click() })
const newRowMs = await until(`(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].filter(g => g.querySelector('button')?.title?.includes('新对话')).length === 1 && !document.querySelector('aside[aria-label="会话列表"] .group.bg-accent-soft [aria-label="运行中"]'))()`, 4000, 16)
R.newChatMs = newRowMs
console.log('[new-chat]', newRowMs, 'ms')
R.composerFocusAfterNew = await evl(() => document.activeElement?.tagName === 'TEXTAREA')
R.rowsAfterNew = await rows()
await shot('03-after-new-chat', list)
save()

// ---------- B 快流 → 完成未读绿点 ----------
await typeSend('B任务：讲讲双链实践')
console.log('[B done]', await until(`(() => { const sec = document.querySelector('section[aria-label="会话"]'); return sec && !sec.querySelector('[aria-label="运行中"]') && sec.textContent.includes('先链接') })()`, 15000))
await sleep(800)
R.afterB = await rows() // B 完成未读：绿点应即时出现
await shot('03b-afterB-list', list)
save()

// ---------- C 快流 → 未读 → 点开即读 ----------
await evl(() => { document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click() })
await until(`(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].filter(g => g.querySelector('button')?.title?.includes('新对话')).length === 1)()`, 4000)
await typeSend('C任务：讲讲版本快照')
await until(`(() => { const sec = document.querySelector('section[aria-label="会话"]'); return sec && !sec.querySelector('[aria-label="运行中"]') && sec.textContent.includes('版本快照') })()`, 15000)
// 切走（点 A 行）→ C 变后台未读绿点出现
await evl(() => { const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('A任务')); g?.querySelector('button')?.click() })
const cDotT = await until(`(() => { const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('C任务')); return g && g.querySelector('[aria-label="未读"]') })()`, 4000, 16)
R.cDotAppearMs = cDotT
R.rows3 = await rows() // 期望：A running、B unread、C unread
await shot('04-multistate-unread', list)

// ---------- 面 3：绿点已读即时性（C 行点开 → 点消失毫秒级） ----------
R.readDisappearMs = await evl(() => new Promise(res => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('C任务'))
  const btn = g?.querySelector('button')
  if (!btn) return res(-2)
  const t0 = performance.now()
  btn.click()
  const poll = () => {
    const dot = btn.querySelector('[aria-label="未读"]')
    if (!dot) return res(+(performance.now() - t0).toFixed(1))
    if (performance.now() - t0 > 3000) return res(-1)
    requestAnimationFrame(poll)
  }
  requestAnimationFrame(poll)
}))
R.readPersistFile = (() => { try { return Object.keys(JSON.parse(fs.readFileSync(`${HOME}/settings.json`, 'utf8')).ai_read_at ?? {}).length } catch (e) { return 'ERR' } })()

// ---------- D 错误态 ----------
await evl(() => { document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click() })
await until(`(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].filter(g => g.querySelector('button')?.title?.includes('新对话')).length === 1)()`, 4000)
failNext = true
await typeSend('D任务：这次会失败吗')
await sleep(2500)
R.rows4 = await rows() // A running?（12s 慢流可能已完→unread）
R.dRowDom = await evl(() => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('D任务'))
  if (!g) return null
  const dot = g.querySelector('[aria-label="未读"]')
  const cs = dot ? getComputedStyle(dot) : null
  return { dotPresent: !!dot, bg: cs?.backgroundColor, titleAttr: dot?.getAttribute('title') }
})
await shot('05-multistate-4rows', list)
await shot('05b-multistate-full')
R.iconsMulti = await icons()

// ---------- 面 1b：四挂载面一致性 ----------
const measureDots = sel => evl(sel2 => {
  const root = [...document.querySelectorAll(sel2)].find(x => x.offsetParent !== null)
  if (!root) return null
  const probe = [...root.querySelectorAll('[aria-label="运行中"] span, [aria-label="未读"]')].map(el => {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el)
    return { kind: el.getAttribute('aria-label'), w: +r.width.toFixed(1), h: +r.height.toFixed(1), x: +r.x.toFixed(1), bg: cs.backgroundColor, anim: cs.animationName, dur: cs.animationDuration, delay: cs.animationDelay }
  })
  return probe
})
// 坞/文档右面板（同一 aside[aria-label="AI 坞"]，tool===null 才渲染）：开笔记 → Ctrl+J → E 慢流 → 下拉量测
await blur()
await page.keyboard.press('Control+k')
await until(`(() => !!document.querySelector('[role="dialog"][aria-label="命令面板"] input'))()`, 6000)
await evl(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); if (i) { const st = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; st.call(i, '增量索引'); i.dispatchEvent(new Event('input', { bubbles: true })) } })
await until(`(() => [...document.querySelectorAll('[role="dialog"][aria-label="命令面板"] [role="option"]')].some(o => o.textContent.includes('增量索引')))()`, 6000)
await page.keyboard.press('Enter')
console.log('[note open]', await until(`(() => !!document.querySelector('.ProseMirror'))()`, 8000))
await sleep(600)
const dockExpr = `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return a && a.offsetParent !== null })()`
await blur()
if (!(await evl(dockExpr))) await page.keyboard.press('Control+j')
console.log('[dock open]', await until(dockExpr, 6000))
// 坞上发起慢流 E：让运行中三点也出现在坞下拉里（一致性取证）
try {
  await typeSend('E任务：后台长任务跑一会儿', 'aside[aria-label="AI 坞"]')
  console.log('[E running]', await until(`(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return a.querySelector('[aria-label="运行中"]') })()`, 8000))
} catch (e) { R.dockSendErr = String(e).message?.slice(0, 120); save() }
await evl(() => { const a = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(x => x.offsetParent !== null); a?.querySelector('button[aria-haspopup="menu"]')?.click() })
console.log('[dock menu]', await until(`(() => !!document.querySelector('[role="menu"][aria-label="历史对话"]'))()`, 4000))
await sleep(300)
R.dockIcons = await measureDots('[role="menu"][aria-label="历史对话"]')
R.docIcons = R.dockIcons // 坞与文档右面板是同一挂载面（aside[aria-label="AI 坞"]）
await shot('06-dock-dropdown', 'aside[aria-label="AI 坞"]')
await shot('07-doc-right-panel-full')
await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
// 专注浮层：Ctrl+Shift+Enter 专注 → Ctrl+J 浮层
await blur()
await page.keyboard.press('Control+Shift+Enter')
console.log('[focus on]', await until(`(() => !!document.querySelector('.nova-focus'))()`, 6000))
await sleep(400)
await blur()
await page.keyboard.press('Control+j')
console.log('[overlay open]', await until(`(() => [...document.querySelectorAll('div')].some(d => d.textContent?.trim() === 'AI 助手（专注浮层 · Ctrl+J 收回）' && d.offsetParent !== null))()`, 6000))
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-haspopup') === 'menu' && (b.textContent ?? '').includes('历史对话')))?.click() })
await until(`(() => !!document.querySelector('[role="menu"][aria-label="历史对话"]'))()`, 4000)
await sleep(300)
R.focusIcons = await measureDots('[role="menu"][aria-label="历史对话"]')
await shot('08-focus-overlay-dropdown')
await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
await page.keyboard.press('Control+Shift+Enter') // 退专注
await sleep(600)

// ---------- 回 AI 标签收尾观察（A 完成后 unread 转 AC 状态） ----------
await blur()
await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await sleep(1500)
R.rowsFinal = await rows()
await shot('09-final-list', list)
save()
try { electron.kill(); execSync(`taskkill /F /T /PID ${electron.pid}`, { stdio: 'ignore' }) } catch {}
await sleep(2500)

// ---------- 重启持久化：B 未读保留 / C 已读不回弹 ----------
;({ electron, browser } = await launch('r2'))
if (!browser) { console.log('[FATAL] 重启 CDP 未连上'); ai.close(); process.exit(1) }
const page2 = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
const evl2 = (fn, arg) => page2.evaluate(fn, arg)
await page2.evaluate(() => new Promise(r => setTimeout(r, 500)))
await evl2(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
const ok2 = await evl2(`(() => { const a = document.querySelector('aside[aria-label="会话列表"]'); return !!a && a.offsetParent !== null })()`, )
for (let i = 0; i < 40 && !ok2; i++) await sleep(300)
await sleep(800)
R.afterRestart = await evl2(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].map(g => ({
  title: g.querySelector('button')?.title?.slice(0, 22),
  running: !!g.querySelector('[aria-label="运行中"]'),
  unread: !!g.querySelector('[aria-label="未读"]'),
})))
await page2.screenshot({ path: `${RUN}/shots/10-after-restart.png` }).catch(() => {})
fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(R, null, 1))
try { electron.kill(); execSync(`taskkill /F /T /PID ${electron.pid}`, { stdio: 'ignore' }) } catch {}
ai.close()
console.log('[DONE]', JSON.stringify(Object.keys(R)))
