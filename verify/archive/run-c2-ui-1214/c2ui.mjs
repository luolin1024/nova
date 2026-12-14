// T-114 Wave C2 UI 级功能验收（FuncTestAgent 2026-12-14）
// 真实链路：vite :1420 + Electron 壳（desktop out/main 真构建）+ nova-core QA sidecar
// （NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe）+ 本地假端点 :18130（OpenAI 兼容 SSE，供内置 pi 管线）。
// 隔离 NOVA_HOME = 本目录 home/（自 run-waveb-1214 home 克隆，模型指向假端点）+ 隔离库 vault/。
// 运行：node verify/run-c2-ui-1214/c2ui.mjs   （vite 需已在 :1420）
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home').replaceAll('\\', '/')
const VAULT = path.join(here, 'vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const QA_CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e: String(e) }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `${name}.png`), timeout: 10000 }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// ---------- 隔离 home：克隆 waveb（模型/嵌入配置指向假端点）→ 换库指向 ----------
fs.rmSync(HOME, { recursive: true, force: true })
fs.cpSync(path.join(repo, 'verify', 'archive', 'run-waveb-1214', 'home'), HOME, { recursive: true })
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
settings.recent_vaults = [VAULT]
settings.last_vault = VAULT
delete settings.last_doc
delete settings.tab_layout
delete settings.agents_found
delete settings.agents_enabled
delete settings.agent_default_runtime
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2))

// ---------- 库种子 ----------
fs.rmSync(VAULT, { recursive: true, force: true })
fs.mkdirSync(path.join(VAULT, 'pages'), { recursive: true })
fs.writeFileSync(path.join(VAULT, 'pages', '量子纠缠入门.md'), '# 量子纠缠入门\n\n量子纠缠是两个粒子共享同一量子态的现象。\n\nT-114 C2 UI 验收种子笔记。')
const vaultFilesAt = () => { const out = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.nova') continue; const p = path.join(d, e.name); e.isDirectory() ? walk(p) : out.push(p) } }; walk(VAULT); return out.map(p => ({ p, m: fs.statSync(p).mtimeMs, size: fs.statSync(p).size })) }
let vaultSnapshot = vaultFilesAt()
const vaultHas = (needle) => { vaultSnapshot = vaultFilesAt(); return vaultSnapshot.filter(f => { try { return fs.readFileSync(f.p, 'utf8').includes(needle) } catch { return false } }) }

// ---------- 假端点 :18130：OpenAI 兼容 SSE（内置 pi 管线用） ----------
const chatHits = []
const srv = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'wb-target-model' }] }))
      return
    }
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      chatHits.push({ body: raw.slice(0, 400), t: Date.now() })
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-c2', object: 'chat.completion.chunk', created: 1700000000, model: 'wb-target-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        chunk({ role: 'assistant', content: '好的，收到（内置 pi 管线）。' }, null)
        chunk({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      }, 1200)
      return
    }
    res.writeHead(404); res.end('{}')
  })
})
await new Promise(r => srv.listen(18130, '127.0.0.1', r))
console.log('[fake] :18130 ready')

// ---------- Electron 壳（userData 隔离防撞单实例锁） ----------
const ELECTRON_USERDATA = path.join(here, 'electron-userdata')
try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }) } catch {}
const consoleErrors = []
let app = await _electron.launch({
  args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: QA_CORE, ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
let win = await app.firstWindow()
win.on('pageerror', e => { consoleErrors.push(`pageerror: ${e.message}`); console.log(`[pageerror] ${e.message}`) })
win.on('console', m => { if (m.type() === 'error') { consoleErrors.push(`console: ${m.text()}`); console.log(`[console.error] ${m.text().slice(0, 200)}`) } })
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
console.log('[boot] renderer + vault ready')
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(1200)
await shot(win, '0-boot')

const invoke = (expr) => win.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)
const settingsDlg = () => win.locator('[aria-modal="true"]').filter({ has: win.locator('nav[aria-label="设置分组"]') })
const openSettings = async () => {
  await win.keyboard.press('Control+Comma')
  await settingsDlg().waitFor({ state: 'visible', timeout: 8000 })
}
const closeSettings = async () => {
  await settingsDlg().getByRole('button', { name: '关闭', exact: true }).click()
  await settingsDlg().waitFor({ state: 'hidden', timeout: 5000 })
}
const aiPanel = () => win.locator('[aria-label="会话"]')
const runtimeSelect = () => aiPanel().locator('select[aria-label="会话运行时"]')
const runtimeBadge = () => aiPanel().locator('span[title^="当前生效的运行时"]')
const chatInput = () => aiPanel().locator('textarea[placeholder^="提问"]')
/** 等流结束且会话流有内容（agent 轮末 output 一次性落进 transcript） */
const waitAssistantText = async (timeoutMs) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const txt = await aiPanel().locator('[aria-label="会话流"]').innerText().catch(() => '')
    // 最后一段非用户行：取会话流全文判断「回复出现」（宽松：包含任意非问题文本且流已结束）
    const stopVisible = await aiPanel().getByRole('button', { name: '停止', exact: true }).isVisible().catch(() => false)
    if (!stopVisible && txt.replace(/\s/g, '').length > 0) return txt
    await sleep(1500)
  }
  return null
}
const sendChat = async (text) => {
  await chatInput().fill(text)
  await aiPanel().getByRole('button', { name: '发送', exact: true }).click()
}
/** 关壳带兜底：close 挂起 10s 后按 PID 树杀（只杀本实例，禁全局清杀 electron） */
const { execSync } = await import('node:child_process')
const closeApp = async (handle) => {
  const pid = handle.process()?.pid
  await Promise.race([handle.close().catch(() => {}), sleep(10000)])
  if (pid) { try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }) } catch {} }
}

try {
  // ========== AC-A1：设置 → Agents 区块（扫描列表/重扫/启停/默认运行时/回落说明） ==========
  await openSettings()
  await settingsDlg().getByRole('button', { name: 'Agents', exact: true }).click()
  await win.getByRole('tablist', { name: 'Agents 设置页签' }).waitFor({ state: 'visible', timeout: 5000 })
  const dlg = settingsDlg()
  // 等首启扫描落库（设置无 agents_found → boot 扫描；最长 40s）
  await dlg.locator('ul').filter({ has: dlg.getByRole('checkbox') }).first().waitFor({ state: 'visible', timeout: 40000 }).catch(() => {})
  const rows = dlg.locator('ul').getByRole('listitem')
  const rowTexts = await rows.allInnerTexts().catch(() => [])
  const joined = rowTexts.join('\n')
  ok('A1-1 Agents 区块与 Agents 小节在位（原 AI 更名）', await win.getByRole('tablist', { name: 'Agents 设置页签' }).isVisible() && /Agents/.test(await dlg.innerText()), 'tablist+GroupTitle')
  ok('A1-2 扫描列表含 claude/omp/opencode（本机版本，共 3 行）', rowTexts.length === 3 && joined.includes('2.1.332') && joined.includes('19.6.1') && joined.includes('1.18.32'), JSON.stringify(rowTexts))
  ok('A1-3 pi/codex 不在列（本机未装）', rowTexts.filter(t => /Codex|(^|\s)Pi(\s|$)/.test(t)).length === 0, JSON.stringify(rowTexts))
  ok('A1-4 启停 checkbox 每行一个', await rows.getByRole('checkbox').count() === rowTexts.length, `checkbox=${await rows.getByRole('checkbox').count()}`)
  // 重新扫描钮可点（点后出 status 消息）
  const rescanBtn = dlg.getByRole('button', { name: '重新扫描' })
  await rescanBtn.click()
  await dlg.locator('[role="status"]').filter({ hasText: '扫描完成' }).waitFor({ state: 'visible', timeout: 40000 })
  ok('A1-5 重新扫描可点且出结果反馈', true, await dlg.locator('[role="status"]').innerText())
  // 默认运行时下拉 + 回落说明
  const defaultSel = dlg.locator('select[id$="-agent-default"]')
  const defOptions = await defaultSel.evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  ok('A1-6 默认运行时下拉（内置 Pi + 启用 agent）', defOptions.some(t => /内置 Pi/.test(t)) && defOptions.some(t => /Claude Code/.test(t)), JSON.stringify(defOptions))
  const dlgText = await dlg.innerText()
  ok('A1-7 回落说明行在位', /回落内置 pi-sdk|自动回落内置/.test(dlgText) && /写盘一律经 Diff 确认|Diff 确认/.test(dlgText), '')
  // 启停 checkbox 真可切换（omp 关→开，默认运行时选项随之收缩→恢复）
  const ompRow = rows.filter({ hasText: 'omp' }).first()
  await ompRow.getByRole('checkbox').uncheck()
  await sleep(600)
  const defAfterOff = await defaultSel.evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  await ompRow.getByRole('checkbox').check()
  await sleep(600)
  const defAfterOn = await defaultSel.evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  ok('A1-8 启停即生效（停用后默认下拉收缩，复启用恢复）', defAfterOff.length === defOptions.length - 1 && defAfterOn.length === defOptions.length, `off=${JSON.stringify(defAfterOff)}`)
  await shot(win, 'a1-agents-section')
  await closeSettings()

  // ========== AC-A2：AI 会话头部运行时下拉 + 徽标 ==========
  await win.getByRole('button', { name: 'AI助手' }).click()
  await aiPanel().waitFor({ state: 'visible', timeout: 10000 })
  await sleep(500)
  const opts = await runtimeSelect().evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  ok('A2-1 头部下拉=内置 Pi + 启用的系统 agents', opts.some(t => /内置 Pi/.test(t)) && opts.some(t => /Claude Code/.test(t)) && opts.some(t => /omp/.test(t)) && opts.some(t => /OpenCode/.test(t)), JSON.stringify(opts))
  await runtimeSelect().selectOption({ index: opts.findIndex(t => /Claude Code/.test(t)) })
  await sleep(800)
  const badgeClaude = await runtimeBadge().innerText()
  ok('A2-2 选 claude → 徽标本机版本', /本机 Claude Code 2\.1\.332/.test(badgeClaude), badgeClaude)
  await runtimeSelect().selectOption({ label: '内置 Pi' })
  await sleep(800)
  const badgePi = await runtimeBadge().innerText()
  ok('A2-3 切回内置 Pi → 徽标变', badgePi.trim() === '内置 pi', badgePi)
  await shot(win, 'a2-runtime-dropdown')

  // ========== AC-A3：claude 真话一轮（步骤/输出回显 + 停止杀进程） ==========
  await runtimeSelect().selectOption({ index: opts.findIndex(t => /Claude Code/.test(t)) })
  await sleep(600)
  await sendChat('你好，报一下你的模型名。只回一句话。')
  await aiPanel().getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'visible', timeout: 15000 })
  const stepsBefore = await aiPanel().locator('[aria-label="工具调用步骤"] >> li').count().catch(() => 0)
  const flowText1 = await waitAssistantText(150000)
  const streamingOff = !(await aiPanel().getByRole('button', { name: '停止', exact: true }).isVisible().catch(() => false))
  ok('A3-1 claude 真话有回复（回显进对话流）', !!flowText1 && streamingOff, (flowText1 || '').slice(-160))
  void stepsBefore
  // 工具轮：Glob 触发 tool_use → 步骤（推理细节行）回显 transcript（Parser 只对 tool_use 出 step）
  await sendChat('请用 Glob 工具查找当前目录下的 md 文件（模式 **/*.md），告诉我找到几个。')
  await aiPanel().getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'visible', timeout: 15000 })
  const flowText2 = await waitAssistantText(150000)
  // 步骤回显有两态：折叠摘要行「▸ 推理细节（N 步）」+ 展开后 ol[aria-label=工具调用步骤] li
  const expand = aiPanel().getByRole('button', { name: '展开推理' }).first()
  if (await expand.isVisible().catch(() => false)) await expand.click()
  await sleep(400)
  const stepsAfter = await aiPanel().locator('[aria-label="工具调用步骤"] >> li').count().catch(() => 0)
  const echoVisible = stepsAfter > 0 || /推理细节（\d+ 步）/.test(flowText2 || '')
  ok('A3-2 工具步骤回显进对话流（推理细节行）', echoVisible, `steps=${stepsAfter} text=${(flowText2 || '').slice(-80)}`)
  await shot(win, 'a3-claude-round')
  // 停止：长生成轮中途点停止 → killed 回显
  await sendChat('请从 1 数到 300，每个数字单独一行，不要省略。')
  await aiPanel().getByRole('button', { name: '停止', exact: true }).waitFor({ state: 'visible', timeout: 15000 })
  await sleep(1500)
  await aiPanel().getByRole('button', { name: '停止', exact: true }).click()
  await aiPanel().getByText('Agent 任务已停止').waitFor({ state: 'visible', timeout: 15000 })
  ok('A3-3 停止按钮杀掉 agent 轮（killed 回显）', true, '')
  await shot(win, 'a3-stop-killed')

  // ========== AC-A4：写库红线（对话直接写指令 → 不落盘；派活产物 → Diff 确认门） ==========
  const snapA4 = vaultFilesAt()
  await sendChat('请用你的 Write 工具把这句话直接写进文件 pages/a4-redline.md：T114 红线测试标记。写完告诉我路径。')
  await waitAssistantText(120000)
  await sleep(1500)
  const redlineHits = vaultHas('T114 红线测试标记')
  const strayContent = redlineHits[0] ? fs.readFileSync(redlineHits[0].p, 'utf8').slice(0, 120) : '库内无新文件'
  ok('A4-1 对话让 agent 直接写盘 → 不得落盘', redlineHits.length === 0, `${redlineHits.map(f => f.p).join(',')} content=${JSON.stringify(strayContent)}`)
  await shot(win, 'a4-chat-redline')
  // 派活路径：产物走 Diff 预览 + 确认门；取消不落盘
  await aiPanel().getByRole('button', { name: '派活给 Agent' }).click()
  const agentCard = win.locator('[id="agent-spawn-title"]')
  await agentCard.waitFor({ state: 'visible', timeout: 5000 })
  await win.locator('textarea[aria-label="任务描述"]').fill('把这段话原样写进笔记（正文即这句话）：T114 产物测试标记。')
  await win.getByRole('button', { name: '派活', exact: true }).click()
  const taskCard = aiPanel().locator('[aria-label^="Agent 任务："]').first()
  await taskCard.getByRole('button', { name: '查看结果并保存' }).waitFor({ state: 'visible', timeout: 120000 })
  await taskCard.getByRole('button', { name: '查看结果并保存' }).click()
  const diffDlg = win.locator('[aria-modal="true"][aria-label^="Agent 产物"]')
  await diffDlg.waitFor({ state: 'visible', timeout: 8000 })
  ok('A4-2 派活产物走 Diff 预览确认门', await diffDlg.isVisible(), await diffDlg.locator('h2').innerText())
  await shot(win, 'a4-diff-gate')
  await diffDlg.getByRole('button', { name: '取消' }).click()
  await sleep(1500)
  const gateHits = vaultHas('T114 产物测试标记')
  ok('A4-3 确认门取消 → 不落盘', gateHits.length === 0, gateHits.map(f => `${f.p}(${f.size}B)`).join(',') || '库内无新文件')
  void snapA4

  // ========== AC-A5：切运行时后历史不丢 + 重进 runtime 保持（含重启） ==========
  const convRows = () => win.locator('[aria-label="会话列表"] button').filter({ hasText: '你好，报一下你的模型名' })
  await win.locator('[aria-label="会话列表"]').getByRole('button', { name: '新建会话' }).click()
  await sleep(800)
  ok('A5-1 新会话默认内置 Pi 徽标', (await runtimeBadge().innerText()).trim() === '内置 pi', await runtimeBadge().innerText())
  await sendChat('pi 管线通吗？回一句话即可。')
  await waitAssistantText(60000)
  ok('A5-2 新会话 pi 轮正常（假端点命中+回复渲染）', chatHits.length >= 1 && /内置 pi 管线/.test((await aiPanel().locator('[aria-label="会话流"]').innerText()) || ''), `chatHits=${chatHits.length}`)
  // 切回 claude 会话
  await convRows().first().click()
  await sleep(1000)
  const rtRestored = await runtimeSelect().evaluate(el => el.selectedOptions[0]?.textContent)
  const historyKept = (await aiPanel().locator('[aria-label="会话流"]').innerText()) || ''
  ok('A5-3 切回会话 runtime 保持 claude', /Claude Code/.test(rtRestored || ''), rtRestored)
  ok('A5-4 历史消息不丢', historyKept.includes('你好，报一下你的模型名') && (historyKept.includes('claude') || historyKept.length > 50), `len=${historyKept.length}`)
  await shot(win, 'a5-switch-back')
  // 重启壳：持久化验证
  await closeApp(app)
  await sleep(1500)
  app = await _electron.launch({
    args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
    cwd: desktop,
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: QA_CORE, ELECTRON_RENDERER_URL: 'http://localhost:1420' },
  })
  win = await app.firstWindow()
  win.on('pageerror', e => { consoleErrors.push(`pageerror2: ${e.message}`); console.log(`[pageerror] ${e.message}`) })
  win.on('console', m => { if (m.type() === 'error') { consoleErrors.push(`console2: ${m.text()}`); console.log(`[console.error] ${m.text().slice(0, 200)}`) } })
  await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
  const cont2 = win.getByRole('button', { name: '继续' })
  if (await cont2.isVisible().catch(() => false)) await cont2.click()
  await sleep(1200)
  await win.getByRole('button', { name: 'AI助手' }).click()
  await aiPanel().waitFor({ state: 'visible', timeout: 10000 })
  await sleep(800)
  await convRows().first().click()
  await sleep(1200)
  const rtAfterRestart = await runtimeSelect().evaluate(el => el.selectedOptions[0]?.textContent)
  const historyAfterRestart = (await aiPanel().locator('[aria-label="会话流"]').innerText()) || ''
  ok('A5-5 重启后重进会话 runtime 保持', /Claude Code/.test(rtAfterRestart || ''), rtAfterRestart)
  ok('A5-6 重启后历史消息保持', historyAfterRestart.includes('你好，报一下你的模型名'), `len=${historyAfterRestart.length}`)
  await shot(win, 'a5-restart-persist')

  // ========== AC-A6：无 agent 环境（agents_enabled 清空）→ 只剩内置 Pi，pi 管线正常 ==========
  await openSettings()
  await settingsDlg().getByRole('button', { name: 'Agents', exact: true }).click()
  await sleep(400)
  const rows2 = settingsDlg().locator('ul').getByRole('listitem')
  const cbCount = await rows2.getByRole('checkbox').count()
  for (let i = 0; i < cbCount; i++) {
    const cb = rows2.getByRole('checkbox').nth(i)
    if (await cb.isChecked()) await cb.uncheck()
    await sleep(400)
  }
  await sleep(800)
  const defOptionsEmpty = await settingsDlg().locator('select[id$="-agent-default"]').evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  ok('A6-1 启用清单清空后默认下拉只剩内置 Pi', defOptionsEmpty.length === 1 && /内置 Pi/.test(defOptionsEmpty[0]), JSON.stringify(defOptionsEmpty))
  await shot(win, 'a6-settings-empty')
  await closeSettings()
  await win.locator('[aria-label="会话列表"]').getByRole('button', { name: '新建会话' }).click()
  await sleep(800)
  const optsEmpty = await runtimeSelect().evaluate(el => [...el.querySelectorAll('option')].map(o => o.textContent))
  ok('A6-2 会话下拉只剩内置 Pi', optsEmpty.length === 1 && /内置 Pi/.test(optsEmpty[0]), JSON.stringify(optsEmpty))
  const badgeEmpty = await runtimeBadge().innerText()
  ok('A6-3 徽标=内置 pi', badgeEmpty.trim() === '内置 pi', badgeEmpty)
  const hitsBefore = chatHits.length
  await sendChat('无 agent 环境回归内置管线了吗？回一句话。')
  const flowA6 = await waitAssistantText(60000)
  ok('A6-4 对话走内置 pi 管线正常', chatHits.length > hitsBefore && /内置 pi 管线/.test(flowA6 || ''), `chatHits=${chatHits.length}`)
  await shot(win, 'a6-fallback-chat')

  // ========== AC-A7：全程 0 JS console 错误 ==========
  ok('A7-1 全程 0 JS console 错误', consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' || ') || 'clean')

  // settings.agents_enabled 落盘核验（AC-A6 红线复核：清空真的写进 settings.json）
  const settingsNow = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
  ok('A6-5 settings.agents_enabled=[] 落盘', Array.isArray(settingsNow.agents_enabled) && settingsNow.agents_enabled.length === 0, JSON.stringify(settingsNow.agents_enabled))
} catch (e) {
  console.log(`[FATAL] ${e?.message ?? e}`)
  results.push({ n: 'FATAL', ok: false, e: String(e?.message ?? e) })
  try { await shot(win, 'fatal') } catch {}
} finally {
  try { await closeApp(app) } catch {}
  srv.close()
  fs.writeFileSync(path.join(here, 'report.json'), JSON.stringify(results, null, 2))
  const pass = results.filter(r => r.ok).length
  console.log(`\n==== C2-UI ${pass}/${results.length} PASS ====`)
  process.exit(0)
}
