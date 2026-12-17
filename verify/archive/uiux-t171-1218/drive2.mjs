// T-171 UIUX 补充取证（mini-run）：①后台完成绿点全生命周期（出现时机/重启持久/点开即熄）
// ②坞发起流式中切专注浮层 → 断流截断与「运行中」点卡死复现（G3）③三面点几何统一量测。
import fs from 'node:fs'
import http from 'node:http'
import { execSync, spawn } from 'node:child_process'
import path from 'node:path'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const APP = path.join(ROOT, 'app')
const RUN = path.join(ROOT, 'verify/run-uiux-t171-1218')
const PORT = { cdp: 9476, ai: 1432 }
const sleep = ms => new Promise(r => setTimeout(r, ms))
fs.rmSync(path.join(RUN, 'stage2'), { recursive: true, force: true })
for (const d of ['shots', 'stage2/home', 'stage2/userdata', 'stage2/vault/pages']) fs.mkdirSync(path.join(RUN, d), { recursive: true })

const V = `${RUN}/stage2/vault`.replace(/\\/g, '/')
const HOME = `${RUN}/stage2/home`
fs.writeFileSync(`${V}/pages/增量索引.md`, '# 增量索引\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({
  last_vault: V, recent_vaults: [V], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'UIUX 连接', base_url: `http://127.0.0.1:${PORT.ai}/v1`, api_protocol: 'openai' }],
  ai_models: [
    { id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 },
    { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 },
  ],
  active_embed_model_id: 'm2', active_chat_model_id: 'm1',
}))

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
    if (failNext) { failNext = false; res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: '模拟上游故障' } })) }
    const rawQ = (JSON.parse(body || '{}').messages || []).filter(m => m.role === 'user').at(-1)?.content ?? ''
    const q = typeof rawQ === 'string' ? rawQ : Array.isArray(rawQ) ? rawQ.map(p => p?.text ?? '').join('') : String(rawQ)
    const answer = q.includes('A任务') ? '增量索引只重算变化的文件，其余倒排保持原样。'.repeat(20) // ≈5.3s
      : q.includes('G任务') ? '后台长任务演示：继续生成内容不走丢。'.repeat(55) // ≈12s @100ms
      : '这是前台快答。'.repeat(3)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const step = q.includes('A任务') ? 120 : q.includes('G任务') ? 100 : 40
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

const req = createRequire(path.join(APP, 'package.json'))
const { chromium } = req('playwright')
const launch = async tag => {
  const electron = spawn(path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe'),
    [`--remote-debugging-port=${PORT.cdp}`, `--user-data-dir=${RUN}/stage2/userdata`, path.join(ROOT, 'desktop/out/main/index.js')],
    { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', fs.openSync(`${RUN}/${tag}-electron.log`, 'a'), fs.openSync(`${RUN}/${tag}-electron.log`, 'a')],
      env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: path.join(APP, 'src-tauri/target/debug/nova-core.exe') } })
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
let { electron, browser } = await launch('m1')
if (!browser) { console.log('[FATAL] CDP'); ai.close(); process.exit(1) }
const page = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
const shot = (n, loc) => (loc ? page.locator(loc) : page).screenshot({ path: `${RUN}/shots/${n}.png` }).catch(() => {})
const evl = (fn, arg) => page.evaluate(fn, arg)
const until = async (expr, ms = 20000, step = 120) => {
  const t0 = Date.now()
  for (;;) { try { if (await page.evaluate(expr)) return Date.now() - t0 } catch {} ; if (Date.now() - t0 > ms) return -1; await sleep(step) }
}
const save = () => fs.writeFileSync(`${RUN}/results2.json`, JSON.stringify(R, null, 1))
const R = {}
const blur = () => evl(() => document.activeElement?.blur?.())
const list = 'aside[aria-label="会话列表"]'
const rowState = t => evl(t2 => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes(t2))
  return g ? { running: !!g.querySelector('[aria-label="运行中"]'), unread: !!g.querySelector('[aria-label="未读"]') } : null
})
const allRows = () => evl(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].map(g => ({
  title: g.querySelector('button')?.title?.slice(0, 20), running: !!g.querySelector('[aria-label="运行中"]'), unread: !!g.querySelector('[aria-label="未读"]'),
})))
const typeSend = async (q, rootSel = 'section[aria-label="会话"]') => {
  await evl(([q2, rs]) => {
    const root = [...document.querySelectorAll(rs)].find(t => t.offsetParent !== null)
    const ta = root && [...root.querySelectorAll('textarea')].find(t => t.offsetParent !== null)
    if (!ta) throw new Error('no composer')
    ta.focus()
    const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    st.call(ta, q2); ta.dispatchEvent(new Event('input', { bubbles: true }))
  }, [q, rootSel])
  await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)?.click() })
  for (let i = 0; i < 20; i++) {
    const gone = await evl(() => {
      const d = document.querySelector('[role="dialog"]')
      const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
      if (b) { b.click(); return false }
      return !d || d.offsetParent === null
    })
    if (gone) break
    await sleep(250)
  }
}
// 三面点几何（getClientRects 兼容 absolute 菜单）
const geo = () => evl(() => {
  const cs = el => getComputedStyle(el)
  const probe = el => { const r = el.getBoundingClientRect(); return { kind: el.getAttribute('aria-label'), w: +r.width.toFixed(1), h: +r.height.toFixed(1), x: +r.x.toFixed(1), bg: cs(el).backgroundColor, anim: cs(el).animationName, dur: cs(el).animationDuration, delay: cs(el).animationDelay } }
  const inList = [...document.querySelectorAll('aside[aria-label="会话列表"] [aria-label="运行中"] span, aside[aria-label="会话列表"] [aria-label="未读"]')].filter(e => e.getClientRects().length)
  const inMenu = [...document.querySelectorAll('[role="menu"][aria-label="历史对话"] [aria-label="运行中"] span, [role="menu"][aria-label="历史对话"] [aria-label="未读"]')].filter(e => e.getClientRects().length)
  return { list: inList.map(probe), menu: inMenu.map(probe) }
})

await until(`!!document.querySelector('[aria-label="工作模式"]')`, 30000)
await sleep(1000)
await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await until(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`)
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了')?.click() })

// ---------- 相位 A：后台完成绿点全生命周期 ----------
await typeSend('A任务：讲讲增量索引原理')
// 看门狗：首问可能因语义索引未就绪吞掉 send —— 重点发送直至运行点出现
R.aRun = -1
for (let i = 0; i < 5 && R.aRun < 0; i++) {
  R.aRun = await until(`(() => !!document.querySelector('aside[aria-label="会话列表"] [aria-label="运行中"]'))()`, 2500, 100)
  if (R.aRun < 0) await evl(() => {
    const d = document.querySelector('[role="dialog"]')
    const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
    if (b) { b.click(); return }
    const send = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null)
    if (send && !send.disabled) send.click()
  })
  await sleep(400)
}
console.log('[aRun]', R.aRun)
await blur()
await evl(() => { document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click() })
await sleep(400)
await typeSend('B任务：前台快问快答')
R.bDone = await until(`(() => { const sec = document.querySelector('section[aria-label="会话"]'); return sec && !sec.querySelector('[aria-label="运行中"]') && sec.textContent.includes('前台快答') })()`, 12000)
await sleep(600)
R.rowsWhileARunning = await allRows()
await shot('11-b-foreground-a-background', list)
// A 在后台完成：dot 出现时机（rAF 内联观察）
R.aDot = await evl(() => new Promise(res => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('A任务'))
  if (!g) return res(-2)
  const t0 = performance.now()
  let runningSeen = !!g.querySelector('[aria-label="运行中"]')
  const poll = () => {
    const gg = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('A任务'))
    const run = gg?.querySelector('[aria-label="运行中"]')
    const dot = gg?.querySelector('[aria-label="未读"]')
    if (run) runningSeen = true
    if (dot && runningSeen) return res(+((performance.now() - t0) / 1).toFixed(0))
    if (performance.now() - t0 > 20000) return res(-1)
    requestAnimationFrame(poll)
  }
  requestAnimationFrame(poll)
}))
R.rowsAfterAComplete = await allRows()
R.readKeysBeforeClick = (() => { try { const m = JSON.parse(fs.readFileSync(`${HOME}/settings.json`, 'utf8')).ai_read_at ?? {}; return Object.keys(m).filter(k => k.includes('|1')).length } catch { return 'ERR' } })()
R.geoListRunning = null
await shot('12-a-unread-dot', list)
R.geoList = await geo()
save()

// ---------- 重启：未读点持久 ----------
try { electron.kill(); execSync(`taskkill /F /T /PID ${electron.pid}`, { stdio: 'ignore' }) } catch {}
await sleep(2500)
;({ electron, browser } = await launch('m2'))
if (!browser) { console.log('[FATAL] CDP r2'); ai.close(); process.exit(1) }
const p2 = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
const evl2 = (fn, arg) => p2.evaluate(fn, arg)
await p2.evaluate(() => new Promise(r => setTimeout(r, 1200)))
await evl2(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await sleep(1000)
R.rowsAfterRestart = await evl2(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].map(g => ({
  title: g.querySelector('button')?.title?.slice(0, 20), running: !!g.querySelector('[aria-label="运行中"]'), unread: !!g.querySelector('[aria-label="未读"]'),
})))
await p2.screenshot({ path: `${RUN}/shots/13-after-restart.png` }).catch(() => {})
// 点开即熄（毫秒级）
R.clickToReadMs = await evl2(() => new Promise(res => {
  const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('button')?.title?.includes('A任务'))
  const btn = g?.querySelector('button')
  if (!btn) return res(-2)
  const t0 = performance.now()
  btn.click()
  const poll = () => {
    if (!btn.querySelector('[aria-label="未读"]')) return res(+(performance.now() - t0).toFixed(1))
    if (performance.now() - t0 > 3000) return res(-1)
    requestAnimationFrame(poll)
  }
  requestAnimationFrame(poll)
}))
save()
try { electron.kill(); execSync(`taskkill /F /T /PID ${electron.pid}`, { stdio: 'ignore' }) } catch {}
await sleep(2500)

// ---------- 相位 B：坞发起流式 → 切专注浮层（断流/卡点复现）+ 三面点几何 ----------
;({ electron, browser } = await launch('m3'))
if (!browser) { console.log('[FATAL] CDP r3'); ai.close(); process.exit(1) }
const p3 = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
globalThis.__page = p3
const evl3 = p3.evaluate.bind(p3)
const shot3 = (n, loc) => (loc ? p3.locator(loc) : p3).screenshot({ path: `${RUN}/shots/${n}.png` }).catch(() => {})
const until3 = async (expr, ms = 20000, step = 120) => {
  const t0 = Date.now()
  for (;;) { try { if (await evl3(expr)) return Date.now() - t0 } catch {} ; if (Date.now() - t0 > ms) return -1; await sleep(step) }
}
await until3(`!!document.querySelector('[aria-label="工作模式"]')`, 30000)
await sleep(1200)
// 开笔记 → Ctrl+J 坞
await evl3(() => document.activeElement?.blur?.())
await p3.keyboard.press('Control+k')
await until3(`(() => !!document.querySelector('[role="dialog"][aria-label="命令面板"] input'))()`, 6000)
await evl3(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); if (i) { const st = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; st.call(i, '增量索引'); i.dispatchEvent(new Event('input', { bubbles: true })) } })
await until3(`(() => [...document.querySelectorAll('[role="dialog"][aria-label="命令面板"] [role="option"]')].some(o => o.textContent.includes('增量索引')))()`, 6000)
await p3.keyboard.press('Enter')
await until3(`(() => !!document.querySelector('.ProseMirror'))()`, 8000)
await sleep(500)
const dockExpr = `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return a && a.offsetParent !== null })()`
await evl3(() => document.activeElement?.blur?.())
if (!(await evl3(dockExpr))) await p3.keyboard.press('Control+j')
R.dockOpen = await until3(dockExpr, 6000)
// 坞上发 G 慢流 12s
await evl3(([q, rs]) => {
  const root = [...document.querySelectorAll(rs)].find(t => t.offsetParent !== null)
  const ta = root && [...root.querySelectorAll('textarea')].find(t => t.offsetParent !== null)
  if (!ta) throw new Error('no dock composer')
  ta.focus()
  const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  st.call(ta, q); ta.dispatchEvent(new Event('input', { bubbles: true }))
}, ['G任务：坞上长任务跑起来', 'aside[aria-label="AI 坞"]'])
R.gRun = -1
for (let i = 0; i < 5 && R.gRun < 0; i++) {
  R.gRun = await until3(`(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return a && a.offsetParent !== null && a.querySelector('[aria-label="运行中"], [title="正在回复"]') })()`, 2500, 100)
  if (R.gRun < 0) await evl3(() => {
    const d = document.querySelector('[role="dialog"]')
    const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
    if (b) { b.click(); return }
    const send = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null)
    if (send && !send.disabled) send.click()
  })
  await sleep(400)
}
console.log('[gRun]', R.gRun)
await evl3(() => { const a = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(x => x.offsetParent !== null); a?.querySelector('button[aria-haspopup="menu"]')?.click() })
await until3(`(() => !!document.querySelector('[role="menu"][aria-label="历史对话"]'))()`, 4000)
await sleep(300)
R.geoDockMenu = await evl3(() => {
  const cs = el => getComputedStyle(el)
  return [...document.querySelectorAll('[role="menu"][aria-label="历史对话"] [aria-label="运行中"] span, [role="menu"][aria-label="历史对话"] [aria-label="未读"]')].filter(e => e.getClientRects().length).map(el => { const r = el.getBoundingClientRect(); return { kind: el.getAttribute('aria-label'), w: +r.width.toFixed(1), h: +r.height.toFixed(1), x: +r.x.toFixed(1), bg: cs(el).backgroundColor } })
})
await shot3('14-dock-dropdown-g-running', 'aside[aria-label="AI 坞"]')
// G 流式中（~4s 处）切专注浮层
await sleep(2500)
await p3.keyboard.press('Escape'); await p3.keyboard.press('Escape')
await evl3(() => document.activeElement?.blur?.())
await p3.keyboard.press('Control+Shift+Enter')
R.focusOn = await until3(`(() => !!document.querySelector('.nova-focus'))()`, 6000)
await sleep(300)
await evl3(() => document.activeElement?.blur?.())
await p3.keyboard.press('Control+j')
R.overlayOpen = await until3(`(() => [...document.querySelectorAll('div')].some(d => d.textContent?.trim() === 'AI 助手（专注浮层 · Ctrl+J 收回）' && d.offsetParent !== null))()`, 6000)
await evl3(() => { const a = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(x => x.offsetParent !== null); a?.querySelector('button[aria-haspopup="menu"]')?.click() })
await until3(`(() => !!document.querySelector('[role="menu"][aria-label="历史对话"]'))()`, 4000)
await sleep(300)
R.geoOverlayMenu = await evl3(() => {
  const cs = el => getComputedStyle(el)
  return [...document.querySelectorAll('[role="menu"][aria-label="历史对话"] [aria-label="运行中"] span, [role="menu"][aria-label="历史对话"] [aria-label="未读"]')].filter(e => e.getClientRects().length).map(el => { const r = el.getBoundingClientRect(); return { kind: el.getAttribute('aria-label'), w: +r.width.toFixed(1), h: +r.height.toFixed(1), x: +r.x.toFixed(1), bg: cs(el).backgroundColor } })
})
await shot3('15-overlay-dropdown-g-running')
// 等 G 预期结束（12s）+ 缓冲 → 退专注回 AI 标签看行状态
await sleep(12000)
R.overlayStill = await evl3(`(() => { const a = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(x => x.offsetParent !== null); return { run: !!a.querySelector('[aria-label="运行中"], [title="正在回复"]'), stop: [...a.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止') } })()`)
await p3.keyboard.press('Escape'); await p3.keyboard.press('Escape')
await evl3(() => document.activeElement?.blur?.())
await p3.keyboard.press('Control+Shift+Enter')
await sleep(600)
await evl3(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await sleep(1200)
R.rowsAfterG = await evl3(() => [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].map(g => ({
  title: g.querySelector('button')?.title?.slice(0, 20), running: !!g.querySelector('[aria-label="运行中"]'), unread: !!g.querySelector('[aria-label="未读"]'),
})))
await shot3('16-after-g-list')
// 观察卡点：连续采样 8s
R.stuckSamples = []
for (let i = 0; i < 8; i++) {
  R.stuckSamples.push(await evl3(() => {
    const g = [...document.querySelectorAll('aside[aria-label="会话列表"] .group')].find(x => x.querySelector('[aria-label="运行中"]'))
    const sec = document.querySelector('section[aria-label="会话"]')
    return { runRow: g?.querySelector('button')?.title?.slice(0, 14) ?? null, convLen: sec ? sec.textContent.length : 0 }
  }))
  await sleep(1000)
}
await shot3('17-stuck-check', 'aside[aria-label="会话列表"]')
save()
// DB 对照：G 预期 1210 字符
try {
  const { execFileSync } = await import('node:child_process')
  R.dbCheck = execFileSync('python', ['-c', 'import sys,sqlite3,json;c=sqlite3.connect(sys.argv[1]);cur=c.execute("SELECT conversation_id, role, length(content) FROM ai_messages ORDER BY id");print(json.dumps([list(r) for r in cur.fetchall()]))', `${V}/.nova/index.db`], { encoding: 'utf8' }).trim()
} catch (e) { R.dbCheck = 'ERR' }
save()
try { electron.kill(); execSync(`taskkill /F /T /PID ${electron.pid}`, { stdio: 'ignore' }) } catch {}
ai.close()
console.log('[DONE2]', JSON.stringify(Object.keys(R)))
