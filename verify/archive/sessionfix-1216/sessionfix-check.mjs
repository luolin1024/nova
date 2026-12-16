// T-145 三种 AI 会话交互故障的真机复验（第二版：系统 Chromium + 本 worktree vite）。
// 为什么不走 QA exe + 1420：1420 被另一并行 worktree 的 vite 占用（t6481f476e），QA exe 的 devUrl
// 焊死 1420——第一版探针实际验证了别人的前端（已在报告里作废）。本版：
//   vite(9420, 本 worktree) → Playwright chromium 直连 → 页面内活体 store / backend 模块（同源同实例）；
//   backend 走浏览器演示回退路径（与 node --test 同一条路径），清单一经注入即全链路真实 UI/store 逻辑。
// 防呆：第一条断言先核页面 store 里有 aiConvsError 字段（本批改动独有），杜绝再验错树。
// 用法：node verify/run-sessionfix-1216/sessionfix-check.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const RUN_SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(RUN_SELF), '../..')
const APP = path.join(ROOT, 'app')
const RUN = path.join(ROOT, 'verify/run-sessionfix-1216')
const PORT = 9420
const sleep = ms => new Promise(r => setTimeout(r, ms))
for (const d of ['shots']) fs.mkdirSync(path.join(RUN, d), { recursive: true })

const results = []
const record = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`)
}

// ---------- vite dev（本 worktree 前端，独立端口避免与并行会话抢 1420） ----------
const vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--strictPort'], { cwd: APP, stdio: 'ignore' })
let viteUp = false
for (let i = 0; i < 60 && !viteUp; i++) {
  try { viteUp = (await fetch(`http://localhost:${PORT}/`)).ok } catch {}
  if (!viteUp) await sleep(500)
}
record('vite dev（本 worktree 前端，9420）就绪', viteUp)
if (!viteUp) process.exit(1)

const require = createRequire(path.join(APP, 'package.json'))
const { chromium } = require('playwright')
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
await page.goto(`http://localhost:${PORT}/`)
await page.waitForTimeout(1500)

const until = async (fn, ms = 20000, step = 300) => {
  for (let t = 0; t < ms; t += step) {
    try { if (await fn()) return true } catch {}
    await sleep(step)
  }
  return false
}
const txt = sel => page.evaluate(s => document.querySelector(s)?.textContent ?? '', sel)
const storeState = () => page.evaluate(async () => { const m = await import('/src/lib/store.ts'); return m.getState() })
const evl = (fn, arg) => page.evaluate(fn, arg)
const shot = name => page.screenshot({ path: `${RUN}/shots/${name}.png` })

// ---------- 防呆：必须是本 worktree 的代码（aiConvsError 为本批独有字段） ----------
const guardOk = await evl(async () => {
  const m = await import('/src/lib/store.ts')
  return 'aiConvsError' in m.getState()
})
record('防呆：页面 store 含 aiConvsError（确认加载的是本 worktree 代码）', guardOk)
if (!guardOk) { await browser.close(); vite.kill(); process.exit(1) }

// ---------- 载入示例库（真实首启按钮链路） ----------
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('载入示例库'))?.click() })
const booted = await until(async () => (await storeState()).booted && (await storeState()).root !== null)
record('示例库装载（真实首启按钮 → openVault）', booted)

// ---------- 注入会话清单/消息（页面内 backend 模块补丁——浏览器演示路径的真实 UI 链路） ----------
const injected = await evl(async () => {
  const b = await import('/src/lib/backend.ts')
  const now = Math.floor(Date.now() / 1000)
  const conv = { id: 1, title: '演练会话', created_at: now - 3600, updated_at: now - 60, runtime: null }
  const msgs = [
    { id: 1, conversation_id: 1, role: 'user', content: '演练问题是什么？', cites: [], created_at: now - 120, steps: '[]' },
    { id: 2, conversation_id: 1, role: 'assistant', content: '演练回答：根因修复已落到界面。', cites: [], created_at: now - 60, steps: '[]' },
  ]
  const live = [conv]
  b.backend.__seed = { conv, msgs, live }
  b.backend.__ctl = { convsFail: null }
  b.backend.aiConversations = async () => { if (b.backend.__ctl.convsFail) throw new Error(b.backend.__ctl.convsFail); return live }
  b.backend.aiMessages = async () => msgs
  b.backend.aiConversationRuntime = async () => null
  b.backend.aiDeleteConversation = async (_r, id) => { const i = live.findIndex(c => c.id === id); if (i >= 0) live.splice(i, 1) }
  return true
})
const m = await storeState()
await evl(async () => { const s = await import('/src/lib/store.ts'); await s.refreshAiConversations(s.getState().root) })
const convsIn = await until(async () => (await storeState()).aiConvs.length === 1)
record('会话清单镜像装载（补丁后端 → store 镜像）', !!injected && convsIn)

// ---------- 打开 AI 坞（真实槽头按钮链路） ----------
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 对话坞'))?.click() })
const dockOpened = await until(async () => {
  await page.waitForTimeout(100)
  return evl(() => !!document.querySelector('aside[aria-label="AI 坞"] textarea'))
})
record('AI 坞打开（真实槽头按钮 → ensureActiveConversation）', dockOpened)
await until(async () => (await storeState()).aiConvs.length === 1)

const openMenu = async () => {
  const already = await evl(() => !!document.querySelector('aside[aria-label="AI 坞"] [role="menu"]'))
  if (!already) await evl(() => { document.querySelector('aside[aria-label="AI 坞"] [aria-haspopup="menu"]')?.click() })
  await until(async () => evl(() => !!document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')))
  return evl(() => !!document.querySelector('aside[aria-label="AI 坞"] [role="menu"]'))
}
const pickMenuItem = async text => {
  const c = await evl(t => {
    const menu = document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')
    const b = [...menu.querySelectorAll('[role="menuitem"]')].find(x => (x.textContent ?? '').includes(t))
    if (!b) return false
    b.click()
    return true
  }, text)
  await until(async () => evl(() => !document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')))
  return c
}
const newChat = () => evl(() => {
  const aside = document.querySelector('aside[aria-label="AI 坞"]')
  const b = [...aside.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '＋ 新对话')
  if (!b) return false
  b.click()
  return true
})
const composerFocused = () => evl(() => document.activeElement === document.querySelector('aside textarea'))

// ================= S1 故障③：新建对话可见变化 + 不堆叠空句柄；点当前会话有响应 =================
// 点击菜单项带一次重试（首次开菜单可能撞上 dock-active 刷新的重渲染窗口）
let menu1 = null
let clicked = null
let convShown = null
let s1diag = ''
for (let i = 0; i < 2 && !convShown; i++) {
  if (i > 0) await evl(() => { const b = document.querySelector('aside[aria-label="AI 坞"] [aria-haspopup="menu"]'); if (b && !document.querySelector('aside [role="menu"]')) b.click() })
  menu1 = await openMenu()
  s1diag = await evl(() => {
    const m = document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')
    return m ? m.textContent.slice(0, 60) : 'menu-closed'
  })
  clicked = await pickMenuItem('演练会话')
  convShown = await until(async () => (await txt('[aria-label="会话流"]')).includes('演练回答'), 6000)
}
record('S1·历史会话点击有响应（真实列表项 → 消息渲染）', !!menu1 && !!clicked && !!convShown, `菜单内容=${s1diag}`)
// 诊断：菜单项点击链路（presentConversation → onOpenConversation → store.openConversation）断在哪一环
const dbg1 = await evl(async () => {
  const s = await import('/src/lib/store.ts')
  const root = s.getState().root
  let storeThrew = null
  try { s.openConversation(root, 1) } catch (e) { storeThrew = String(e) }
  const st = s.getState()
  return JSON.stringify({ root, storeThrew, n: Object.keys(st.aiSessions).length, conv: st.aiSessions[st.aiActiveId]?.conversationId, msgs: st.aiSessions[st.aiActiveId]?.messages.length })
})
record('S1·诊断：直呼 store.openConversation(root, 1)', !!dbg1, dbg1 ?? '')

const st1 = await storeState()
const k1 = Object.keys(st1.aiSessions).length
record('S1·点开会话句柄状态正确（单句柄、消息 2 条、convId=1）', k1 === 1 && st1.aiSessions[st1.aiActiveId]?.conversationId === 1 && st1.aiSessions[st1.aiActiveId]?.messages.length === 2, JSON.stringify({ n: k1, conv: st1.aiSessions[st1.aiActiveId]?.conversationId, msgs: st1.aiSessions[st1.aiActiveId]?.messages.length }))

await newChat()
const placeholder1 = await until(async () => (await txt('[aria-label="会话流"]')).includes('问点什么') && (await composerFocused()))
const st2 = await storeState()
record('S1·「＋新对话」可见变化（transcript 清空 + 焦点进输入框）', !!placeholder1, '占位文案 + activeElement=textarea')
record('S1·新建开新句柄（convId=null）', Object.keys(st2.aiSessions).length === 2 && st2.aiSessions[st2.aiActiveId]?.conversationId === null, JSON.stringify({ n: Object.keys(st2.aiSessions).length }))

await newChat()
const st3 = await storeState()
record('S1·再点「＋新对话」不堆叠空句柄（句柄数 2 不变、原地呈现、焦点再进输入框）', Object.keys(st3.aiSessions).length === 2 && (await composerFocused()), JSON.stringify({ n: Object.keys(st3.aiSessions).length }))

// 点当前会话（下拉里再点同一项）：下拉收起 + 呈现会话，不造双句柄
const menu2 = await openMenu()
const picked2 = await pickMenuItem('演练会话')
const st4ok = await until(async () => { const s = await storeState(); return Object.keys(s.aiSessions).length === 2 && s.aiSessions[s.aiActiveId]?.conversationId === 1 })
record('S1·点「当前会话」有响应（下拉收起、会话呈现、无新句柄）', !!menu2 && !!picked2 && !!st4ok)

// ================= S3 故障①：句柄曾装载失败 → 错误可见可操作，重开即重试 =================
const convKey = await evl(async () => {
  const s = await (await import('/src/lib/store.ts')).getState()
  return Number(Object.keys(s.aiSessions).find(k => s.aiSessions[k].conversationId === 1))
})
await evl(async k => { const s = await import('/src/lib/store.ts'); s.aiUpdate(k, x => ({ ...x, error: '演练：装载失败', messages: [] })) }, convKey)
const errCard = await until(async () => (await txt('[aria-label="会话装载失败"]')).includes('重试装载'))
record('S3·失败句柄错误可见且可操作（错误卡 + 重试装载按钮）', !!errCard)
await shot('s3-error-card')

const menu3 = await openMenu()
const picked3 = await pickMenuItem('演练会话')
const recovered = await until(async () => !(await evl(() => !!document.querySelector('[aria-label="会话装载失败"]'))) && (await txt('[aria-label="会话流"]')).includes('演练回答'))
const st5 = await storeState()
record('S3·列表重开失败句柄即重试装载（错误退场、消息再装载、不另造句柄）', !!menu3 && !!picked3 && !!recovered && st5.aiSessions[convKey]?.error === null && st5.aiSessions[convKey]?.messages.length === 2 && Object.keys(st5.aiSessions).length === 2, JSON.stringify({ err: st5.aiSessions[convKey]?.error, msgs: st5.aiSessions[convKey]?.messages.length, n: Object.keys(st5.aiSessions).length }))
await shot('s3-recovered')

await evl(async k => { const s = await import('/src/lib/store.ts'); s.aiUpdate(k, x => ({ ...x, error: '演练：装载失败二', messages: [] })) }, convKey)
await until(async () => evl(() => !!document.querySelector('[aria-label="会话装载失败"]')))
await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '重试装载')?.click() })
const recovered2 = await until(async () => !(await evl(() => !!document.querySelector('[aria-label="会话装载失败"]'))) && (await txt('[aria-label="会话流"]')).includes('演练回答'))
record('S3·「重试装载」按钮独立可用（后端恢复后再装载成功）', !!recovered2)

// ================= S4 故障②：报错态「＋新对话」有响应 =================
await newChat() // 切到干净空句柄
const blankKey = await evl(async () => { const s = await (await import('/src/lib/store.ts')).getState(); return s.aiSessions[s.aiActiveId]?.conversationId === null ? s.aiActiveId : null })
await evl(async k => { const s = await import('/src/lib/store.ts'); s.aiUpdate(k, x => ({ ...x, error: '演练：上一轮失败' })) }, blankKey)
const errLine = await until(async () => evl(() => [...document.querySelectorAll('[role="alert"]')].some(a => (a.textContent ?? '').includes('演练：上一轮失败'))))
record('S4·报错态就位（错误行可见）', !!errLine)
await shot('s4-error-state')
await newChat()
const s4ok = await until(async () => !(await evl(() => [...document.querySelectorAll('[role="alert"]')].some(a => (a.textContent ?? '').includes('演练：上一轮失败')))) && (await composerFocused()))
const st6 = await storeState()
record('S4·报错态「＋新对话」有响应（新空句柄、错误不跟随、焦点进输入框）', !!s4ok && st6.aiSessions[st6.aiActiveId]?.error === null, JSON.stringify({ n: Object.keys(st6.aiSessions).length, err: st6.aiSessions[st6.aiActiveId]?.error }))
await newChat()
const st7 = await storeState()
record('S4·报错残留句柄不引发堆叠（再点仍复用干净空句柄）', Object.keys(st7.aiSessions).length === Object.keys(st6.aiSessions).length, JSON.stringify({ n: Object.keys(st7.aiSessions).length }))

// ================= S2 故障①：清单装载失败不再吞成空列表（真实 UI 链路） =================
// 先经真实删除链路清空清单（错误态只在空列表呈现——空态才有「为什么是空的」要回答）
const menu4 = await openMenu()
const delClicked = await evl(() => {
  const menu = document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')
  const b = [...menu.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === '删除对话：演练会话')
  if (!b) return false
  b.click()
  return true
})
const emptied = await until(async () => (await storeState()).aiConvs.length === 0)
record('S2·真实删除链路清空清单（删除会话 → 镜像刷新）', !!menu4 && !!delClicked && !!emptied)

await evl(async () => { const b = await import('/src/lib/backend.ts'); b.backend.__ctl.convsFail = '演练：清单读不到' })
await evl(async () => { const s = await import('/src/lib/store.ts'); await s.refreshAiConversations(s.getState().root) })
const menu5 = await openMenu()
const dropErr = await until(async () => (await evl(() => document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')?.textContent ?? '')).includes('演练：清单读不到'))
record('S2·坞历史下拉：清单失败原因可见 + 重试入口', !!menu5 && !!dropErr)
await shot('s2-dropdown-error')

const retried = await evl(() => {
  const menu = document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')
  const b = [...menu.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '重试')
  if (!b) return false
  b.click()
  return true
})
const stillErr = await until(async () => (await evl(() => document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')?.textContent ?? '')).includes('演练：清单读不到'))
record('S2·重试仍失败时错误持续可见（不静默吞回空列表）', !!retried && !!stillErr)

await evl(async () => { const b = await import('/src/lib/backend.ts'); b.backend.__ctl.convsFail = null; b.backend.__seed.live.push(b.backend.__seed.conv) })
await evl(() => { const menu = document.querySelector('aside[aria-label="AI 坞"] [role="menu"]'); const b = [...menu.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '重试'); b?.click() })
const convBack = await until(async () => { const s = await storeState(); return s.aiConvs.length === 1 && s.aiConvsError === null })
record('S2·恢复后重试装载回真实清单（错误退场、数据回归）', !!convBack, JSON.stringify({ n: (await storeState()).aiConvs.length, err: (await storeState()).aiConvsError }))

// AI 会话模式左栏（ConversationList）同一条错误链路：真实删除清空 → 注入失败 → 列表错误可见
await evl(async () => { const s = await import('/src/lib/store.ts'); s.openToolTab('ai') })
const listMounted = await until(async () => evl(() => !!document.querySelector('[aria-label="会话列表"]')))
await evl(() => { const list = document.querySelector('[aria-label="会话列表"]'); const b = [...list.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '').startsWith('删除会话')); b?.click() })
const emptied2 = await until(async () => (await storeState()).aiConvs.length === 0)
await evl(async () => { const b = await import('/src/lib/backend.ts'); b.backend.__ctl.convsFail = '演练：清单读不到二' })
await evl(async () => { const s = await import('/src/lib/store.ts'); await s.refreshAiConversations(s.getState().root) })
const listErr = await until(async () => (await txt('[aria-label="会话列表"]')).includes('演练：清单读不到二'))
record('S2·AI 模式会话列表：失败原因可见 + 重试入口', !!listMounted && !!emptied2 && !!listErr)
await shot('s2-list-error')
await evl(async () => { const b = await import('/src/lib/backend.ts'); b.backend.__ctl.convsFail = null; b.backend.__seed.live.push(b.backend.__seed.conv) })
await evl(() => { const list = document.querySelector('[aria-label="会话列表"]'); const b = [...list.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '重试'); b?.click() })
const listBack = await until(async () => { const s = await storeState(); return s.aiConvs.length === 1 && s.aiConvsError === null && (await txt('[aria-label="会话列表"]')).includes('演练会话') })
record('S2·列表重试装载回真实清单', !!listBack)

await shot('final-state')

await browser.close()
vite.kill()

const pass = results.filter(r => r.ok).length
console.log(`\n==== T-145 sessionfix-check: ${pass}/${results.length} PASS ====`)
fs.writeFileSync(`${RUN}/check-results.json`, JSON.stringify(results, null, 2))
process.exit(pass === results.length ? 0 : 1)
