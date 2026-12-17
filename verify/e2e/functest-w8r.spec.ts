// FunTestW8（规则 10 独立验收）：本 spec 覆盖实现方 spec（palette-157 / w8-inject / t169-autoupdate）之外的
// 两块——T-156 澄清持久化全链（切挂载面可答 + 落库 + 一轮为限 + 重启回放）与 T-167 WM_CLOSE 优雅关窗回归。
// T-157/158/169 直接跑实现方 spec；研究链既有回归（失败重试/Esc 零落盘）跑 functest-w6 的 W6-2d/2e。
// 产物：verify/run-functest-w8-1218/shots/；隔离 stage 收尾即删。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, killPid, startSearchMock, ROOT, type App } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-functest-w8-1218')
const SHOTS = `${RUN}/shots`

function stageW(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, db: `${dir}/vault/.nova/index.db` }
}

async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}

async function portFree(p: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(600) })
    return false
  } catch { return true }
}
async function pickPort(base: number): Promise<number> {
  for (let i = 0; i < 50; i++) if (await portFree(base + i)) return base + i
  throw new Error(`${base}+ 无空闲端口`)
}

function setVal(page: Page, selector: string, value: string) {
  return page.evaluate(`((sel, val) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('元素不存在：' + sel)
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    el.focus(); setter.call(el, val); el.dispatchEvent(new Event('input', { bubbles: true }))
    return el.value
  })(${JSON.stringify(selector)}, ${JSON.stringify(value)})`)
}

/** 库内 SQLite 取证（WAL 库 busy_timeout）：SELECT 返回 JSON 行 */
const PY_DB = `import sys,sqlite3,json
db, sql = sys.argv[1], sys.argv[2]
c = sqlite3.connect(db, timeout=15)
c.execute("PRAGMA busy_timeout=12000")
cur = c.execute(sql)
if cur.description:
    print(json.dumps([list(map(str, r)) for r in cur.fetchall()], ensure_ascii=False))
else:
    c.commit(); print("ok")`
function dbq(db: string, sql: string): string {
  return execFileSync('python', ['-c', PY_DB, db, sql], { encoding: 'utf8' }).trim()
}
async function untilDb(db: string, sql: string, want: (rows: string[][]) => boolean, ms = 15000): Promise<string[][]> {
  for (let t = 0; t < ms; t += 500) {
    try {
      const rows = JSON.parse(dbq(db, sql)) as string[][]
      if (want(rows)) return rows
    } catch {}
    await sleep(500)
  }
  throw new Error(`DB 断言超时：${sql} → ${dbq(db, sql)}`)
}

// ---------- UI 驱动（w6 同一套命中方式） ----------
const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`
const col1Visible = `(() => { const a = document.querySelector('aside[aria-label="文件组织栏"]'); return !!a && a.offsetParent !== null })()`
/** 当前可见对话面（坞 aside / 会话 section / 专注浮层 aside） */
const visibleRoot = `[...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)`
const clarifyInRoot = `(() => { const r = ${visibleRoot}; const i = r?.querySelector('[aria-label="澄清回答"]'); return i && i.offsetParent !== null ? (r.querySelector('[aria-label^="研究任务："]')?.textContent ?? '') : null })()`
const visibleBtn = (text: string) => `(() => { const r = ${visibleRoot}; const b = r ? [...r.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(text)}) : null; return b && b.offsetParent !== null })()`

async function openDock(page: Page) {
  await page.keyboard.press('Control+j')
  await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 15000, 300)
}
async function openAiTab(page: Page) {
  await page.evaluate(`${modeBtn('AI助手')}?.click()`)
  await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300)
}
async function researchReady(page: Page, aiPort: number, searchPort: number) {
  await openDock(page)
  await page.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { engines: ['tavily'], tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  const ok = await until(page, `(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return sw && !sw.className.includes('text-faint') ? 'ok' : null
  })()`, 15000, 400)
  if (ok !== 'ok') throw new Error('研究开关未就绪')
}
async function runResearch(page: Page, question: string) {
  const ta = await page.evaluate(`(() => {
    const t = ${visibleRoot}
    if (!t) return false
    const ta = t.querySelector('textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(question)}); ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  expect(ta, '对话输入框在').toBe(true)
  await page.evaluate(`(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    if (sw && sw.getAttribute('aria-checked') !== 'true') sw.click()
    return true
  })()`)
  await sleep(300)
  await page.evaluate(`(() => {
    const r = ${visibleRoot}
    const btn = [...(r?.querySelectorAll('button') ?? [])].find(b => ['发送', '开始研究'].includes((b.textContent ?? '').trim()))
    btn?.click()
    return btn ? (btn.textContent ?? '').trim() : 'no-btn'
  })()`)
}

// ---------- 脚本化假模型（w6 同一形状：拆解按次数给响应） ----------
interface ScriptedOpts { breakdown?: (n: number, userText: string) => string | null | undefined; report?: string }
function startScriptedAI(port: number, opts: ScriptedOpts = {}) {
  let breakdownN = 0
  const log: { user: string; system: string }[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/embeddings')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return
      }
      if (req.url!.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return
      }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = (c: unknown) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? '').join('') : String(c ?? '')))
      const user = msgs.filter((m: { role: string }) => m.role === 'user').map((m: { content: unknown }) => flat(m.content)).join('\n')
      const SUBS = JSON.stringify(['子问题一：澄清主题的公开资料', '子问题二：实现机制', '子问题三：对比方案'])
      let answer: string
      if (user.includes('拆成 3 到')) {
        breakdownN++
        log.push({ user, system: msgs.map((m: { content: unknown }) => flat(m.content)).join('\n') })
        const scripted = opts.breakdown?.(breakdownN, user)
        if (scripted === null) {
          res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'mock breakdown down' } })); return
        }
        answer = scripted ?? SUBS
      } else if (user.includes('写一份研究报告')) {
        log.push({ user, system: '' })
        answer = opts.report ?? ['## 研究结论', '', '要点一 [1]。', '', '要点二 [2]。'].join('\n')
      } else {
        log.push({ user, system: '' })
        answer = 'chat 回复正文。'
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
          res.write('data: [DONE]\n\n'); res.end()
          return
        }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
        i += 12
      }, 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise<{ server: http.Server; log: typeof log; breakdownCalls: () => number }>(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, log, breakdownCalls: () => breakdownN }))
  })
}

const CLARIFY_Q = '这个研究想聚焦个人使用还是团队协作场景？'
const ANSWER = '聚焦个人笔记场景，重点是本地检索速度'

test('W8R-1 T-156 澄清持久化全链：三挂载面可答 + V36 落库 + 一轮为限 + 重启回放', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9455)
  const aiPort = await pickPort(18710)
  const searchPort = await pickPort(18810)
  const { dir, home, userdata, db } = stageW('t156')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/种子.md`, '# 种子\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const Q = '调研我的澄清持久化链路'
  const { server: aiSrv, log, breakdownCalls } = await startScriptedAI(aiPort, {
    breakdown: n => (n === 1 ? JSON.stringify({ clarify: CLARIFY_Q }) : undefined),
  })
  const { server: searchSrv, queries } = await startSearchMock(searchPort)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    await runResearch(page, Q)

    // ① 坞面：澄清卡在、可答；DB V36 + 问题已落库、answer 空
    expect(await until(page, `!!${visibleRoot}`, 20000, 300), '可见对话面在').toBeTruthy()
    expect(await until(page, clarifyInRoot, 120000, 600), '坞面澄清问题卡可见').toContain('聚焦个人使用还是团队协作场景')
    await shotF(page, 't156-1-dock-clarify')
    await untilDb(db, 'PRAGMA user_version', r => r[0]?.[0] === '36', 10000)
    await untilDb(db, `SELECT clarify_question, clarify_answer, state, stage FROM research_tasks`, r =>
      r[0]?.[0] === CLARIFY_Q && r[0]?.[1] === '' && r[0]?.[2] === 'waiting_confirmation' && r[0]?.[3] === 'breakdown', 15000)

    // ② 切 AI 标签面：同问题同输入（卡在且可答）
    await openAiTab(page)
    expect(await until(page, clarifyInRoot, 15000, 300), 'AI 标签面澄清卡可见').toContain('聚焦个人使用还是团队协作场景')
    await shotF(page, 't156-2-aitab-clarify')

    // ③ 切回坞：卡仍在（多面挂载 sweep 不打断在途澄清——每进程每库一次）
    await page.keyboard.press('Escape')
    await sleep(300)
    await openDock(page)
    expect(await until(page, clarifyInRoot, 15000, 300), '切回坞澄清卡仍在').toContain('聚焦个人使用还是团队协作场景')
    await untilDb(db, `SELECT state FROM research_tasks`, r => r[0]?.[0] === 'waiting_confirmation', 5000)
    await shotF(page, 't156-3-dock-again')

    // ④ 专注浮层：Escape 退坞 → Ctrl+Shift+Enter 专注 → Ctrl+J 拉浮层 → 卡在且可答
    await page.keyboard.press('Escape')
    await sleep(300)
    await page.keyboard.press('Control+Shift+Enter')
    await until(page, `!${col1Visible}`, 10000, 300)
    await page.keyboard.press('Control+j')
    await until(page, `(() => {
      const t = [...document.querySelectorAll('span')].find(s => (s.textContent ?? '').includes('专注浮层'))
      const a = document.querySelector('aside[aria-label="AI 坞"]')
      return t && a && a.offsetParent !== null ? 'ok' : null
    })()`, 15000, 300)
    expect(await until(page, clarifyInRoot, 15000, 300), '专注浮层澄清卡可见').toContain('聚焦个人使用还是团队协作场景')
    await shotF(page, 't156-4-overlay-clarify')

    // ⑤ 浮层内作答 → 一轮为限：回答落库 + 重拆 prompt 带答案与「不再问」标记 → 检索 → 报告门
    await setVal(page, '[aria-label="澄清回答"]', ANSWER)
    await page.evaluate(`(() => { const r = ${visibleRoot}; [...r.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续研究')?.click(); return true })()`)
    await untilDb(db, `SELECT clarify_answer FROM research_tasks`, r => r[0]?.[0] === ANSWER, 15000)
    expect(await until(page, `(${visibleBtn('报告预览，确认落盘')}) ? 'ok' : null`, 240000, 800), '自主续跑到报告门').toBe('ok')
    expect(breakdownCalls(), '拆解恰好两轮（一轮为限，答后不再问）').toBe(2)
    const second = log.filter(l => l.user.includes('拆成 3 到')).at(-1)
    expect(second?.user, '回答折入重拆 prompt').toContain(ANSWER)
    expect(second?.user, '带答案后禁再问标记').toContain('用户对上一轮澄清的回答')
    expect(queries.length, '检索已发起（假 Tavily 收到查询）').toBeGreaterThanOrEqual(1)
    await shotF(page, 't156-5-resumed-report-gate')

    // ⑥ 重启回放：硬杀 → 重启 → failed/interrupted 卡回放 澄清问题+你的回答
    killPid(app.child.pid)
    await sleep(2500)
    const port2 = await pickPort(9455)
    const app2 = await launchApp(port2, home, userdata)
    const page2 = app2.page
    try {
      await until(page2, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page2)
      await openDock(page2)
      const card = await until(page2, `(() => { const r = ${visibleRoot}; const c = r?.querySelector('[aria-label^="研究任务："]'); return c && c.offsetParent !== null ? c.textContent : null })()`, 20000, 400)
      expect(card, '重启后研究卡在列').toBeTruthy()
      expect(card, '回放澄清问题').toContain('聚焦个人使用还是团队协作场景')
      expect(card, '回放已答状态').toContain('聚焦个人笔记场景，重点是本地检索速度')
      expect(card, '中断归因在场').toContain('上次研究任务因应用退出中断')
      expect(card, '澄清输入不再出现（已答毕）').not.toContain('补充信息后继续')
      expect(await until(page2, `(${visibleBtn('重新执行')}) ? 'ok' : null`, 8000, 300), '重新执行入口在').toBe('ok')
      await shotF(page2, 't156-6-restart-replay')
      await untilDb(db, `SELECT state, interrupted, clarify_question, clarify_answer FROM research_tasks`, r =>
        r[0]?.[0] === 'failed' && r[0]?.[1] === '1' && r[0]?.[2] === CLARIFY_Q && r[0]?.[3] === ANSWER, 15000)
    } finally {
      await stopAll()
    }
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('W8R-2 T-167 WM_CLOSE：优雅关窗零 TypeError、进程树 ≤1s 全退', async ({ }) => {
  test.setTimeout(180_000)
  const port = await pickPort(9455)
  const { dir, home, userdata } = stageW('t167')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/关窗靶.md`, '# 关窗靶\n\n正文。\n')
  writeHomeConfig(home, VAULT)
  const stderrLog = path.join(ROOT, 'verify/run-review/e2e', `electron-stderr-${port}.log`)
  fs.rmSync(stderrLog, { force: true })
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await shotF(page, 't167-before-close')

    const descendants = (pid: number): { pid: number; name: string }[] => {
      const ps = `function Walk($id,$all,$acc){ $acc[$id]=1; $all | Where-Object { $_.ParentProcessId -eq $id } | ForEach-Object { Walk $_.ProcessId $all $acc } }
$p=${pid}; $all=Get-CimInstance Win32_Process; $acc=@{}; Walk $p $all $acc
$acc.Keys | ForEach-Object { $proc = $all | Where-Object ProcessId -eq $_; if ($proc) { "$_|$($proc.Name)" } }`
      const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' })
      return out.split('\n').filter(l => l.includes('|')).map(l => { const [a, b] = l.trim().split('|'); return { pid: Number(a), name: b } })
    }
    const before = descendants(app.child.pid)
    expect(before.some(p => p.name === 'nova-core.exe'), 'sidecar 在进程树内').toBe(true)

    // WM_CLOSE：taskkill 不带 /F = 向窗口投递 WM_CLOSE，走 renderer approve_close 完整优雅链
    const t0 = Date.now()
    const { promise: exited, resolve: exitResolve } = Promise.withResolvers<void>()
    app.child.once('exit', () => exitResolve())
    execFileSync('taskkill', ['/PID', String(app.child.pid)], { stdio: 'ignore' })
    await Promise.race([exited, sleep(15000)])
    const dt = Date.now() - t0
    expect(app.child.exitCode !== null, '优雅退出完成').toBe(true)
    // 进程树全退（含 nova-core sidecar / gpu / renderer 子进程）
    let leftover: { pid: number; name: string }[] = []
    for (let t = 0; t < 1500; t += 150) {
      leftover = descendants(app.child.pid)
      if (leftover.length === 0) break
      await sleep(150)
    }
    expect(leftover, '进程树全退零滞留').toEqual([])
    expect(dt, `WM_CLOSE 到主进程退出 ≤1s（实测 ${dt}ms）`).toBeLessThanOrEqual(1000)
    // 零 TypeError / destroyed 弹错（fresh stderr log 仅含本实例）
    const log = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, 'utf8') : ''
    expect(log.includes('Object has been destroyed'), '零 destroyed').toBe(false)
    expect(/TypeError/.test(log), '零 TypeError').toBe(false)
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/t167-stderr-clean.txt`, `exit dt=${dt}ms, descendants_before=${before.length}, log_bytes=${log.length}`)
  } finally {
    await stopAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
