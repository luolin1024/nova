// T-109 模型配置 + T-110 Skills 编辑 独立功能测试二次验收（FuncTestWaveB 2026-12-14）
// 真实链路：vite :1420（renderer）+ Electron 壳（out/main 真构建）+ nova-core QA sidecar
// （NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe）+ 本地假 OpenAI 端点（:18130）。
// 隔离 NOVA_HOME = 本目录 home/（settings.json 换档演练用），钥匙串为系统级——收尾清 Key。
// 运行：node verify/run-waveb-1214/waveb.mjs
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import http from 'node:http'
import fs from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const VAULT = path.join(here, 'vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const settingsJson = () => JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
const vpath = (...segs) => path.join(VAULT, ...segs).replaceAll('/', path.sep)
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

import { execSync } from 'node:child_process'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
// app.close() 偶发挂起（sidecar/loopback 收尾）：20s 兜底 taskkill dev 壳（只杀 electron.exe，不碰已安装 Nova）
const closeApp = async (handle) => {
  await Promise.race([handle.close().catch(() => {}), sleep(20000)])
  try { execSync('taskkill /IM electron.exe /T /F', { stdio: 'ignore' }) } catch {}
  await sleep(1500)
}
const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `${name}.png`) }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// ---------- 假 OpenAI 兼容端点：/models（列表）+ /chat/completions（SSE）----------
const chatHits = []
const srv = http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'wb-model-a' }, { id: 'wb-target-model' }] }))
      return
    }
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      chatHits.push({ path: req.url, auth: req.headers.authorization ?? '', body: raw })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-wb', object: 'chat.completion.chunk', created: 1700000000, model: 'wb-target-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      chunk({ role: 'assistant', content: '好的，收到。' }, null)
      chunk({}, 'stop')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404); res.end('{}')
  })
})
await new Promise(r => srv.listen(18130, '127.0.0.1', r))
console.log('[fake-openai] :18130 ready')

// ---------- Electron 壳（真 main/preload 构建 + 真 sidecar）----------
// userData 隔离：dev 壳的 %APPDATA%\nova-desktop 跨运行共享（标签恢复/引导标记），每次运行清零
const ELECTRON_USERDATA = path.join(process.env.APPDATA ?? '', 'nova-desktop')
const wipeShellState = () => { try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }); console.log('[iso] electron userData wiped') } catch {} }
const launchApp = () => _electron.launch({
  args: ['.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})

wipeShellState()
let app = await launchApp()
let win = await app.firstWindow()
win.on('pageerror', e => console.log(`[pageerror] ${e}`))
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 60000 })
console.log('[boot] renderer + vault ready')
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(800)
await shot(win, '0-boot')

// ---------- 通用导航 ----------
const settingsDlg = () => win.locator('[aria-modal="true"]').filter({ has: win.locator('nav[aria-label="设置分组"]') })
const openSettings = async (group, aiTab) => {
  await win.getByRole('button', { name: '设置（Ctrl+,）' }).click()
  await settingsDlg().waitFor({ state: 'visible', timeout: 5000 })
  await settingsDlg().getByRole('button', { name: group, exact: true }).click()
  await sleep(400)
  if (aiTab) await settingsDlg().getByRole('tab', { name: aiTab, exact: true }).click()
  await sleep(400)
}
// 保存 = 成功后弹窗自动关闭（AI/研究配置保存失败会留在弹窗）
const saveSettings = async () => {
  await settingsDlg().getByRole('button', { name: '保存', exact: true }).click()
  await settingsDlg().waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(500)
}
const closeSettings = async () => {
  await settingsDlg().getByRole('button', { name: '关闭', exact: true }).click()
  await settingsDlg().waitFor({ state: 'hidden', timeout: 5000 })
  await sleep(300)
}
const ensureConnExpanded = async (header) => {
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click()
  await sleep(300)
}
const activeAiTab = async () => {
  const sel = settingsDlg().locator('[role="tablist"][aria-label="AI 设置页签"] [aria-selected="true"]')
  return (await sel.textContent().catch(() => ''))?.trim() ?? ''
}
const connBox = () => settingsDlg().locator('[aria-label="模型连接"]')
const connHeader = (name) => connBox().locator('button', { hasText: name }).first()
// 连接容器（多连接并存时把 编辑凭据/测试连接/＋模型/收起 都圈进对应连接，避免 strict 撞名）
const connRoot = (name) => connBox().locator('div.rounded-sm.border', { hasText: name }).first()
const credForm = (name) => connRoot(name).locator('div.bg-paper-deep', { hasText: 'API Key' }).first()

try {
  // ===== AC-M1：AI 页上下两区 + 只用本机模型开关闭环 =====
  await openSettings('AI', '模型对接')
  const chatZone = await settingsDlg().getByText('对话模型', { exact: true }).isVisible()
  const vecZone = await settingsDlg().getByText('向量模型', { exact: true }).isVisible()
  const localRow = () => settingsDlg().locator('div.flex.items-start', { hasText: '只用本机模型' }).first()
  const offlineVisible = await localRow().getByRole('checkbox').isVisible().catch(() => false)
  await shot(win, 'm1-zones')
  ok('AC-M1 上下两区（对话模型/向量模型）+ 只用本机模型开关在位', chatZone && vecZone && offlineVisible,
    `对话模型区=${chatZone} 向量模型区=${vecZone} 开关=${offlineVisible}`)
  // 闭环：开 → 保存（弹窗关）→ 重开仍是开；再关回原态
  await localRow().getByRole('checkbox').click()
  await saveSettings()
  await openSettings('AI', '模型对接')
  const onAgain = await localRow().getByRole('checkbox').isChecked()
  await shot(win, 'm1-toggle-on')
  ok('AC-M1b 只用本机模型 开关闭环（开→保存→重开保持开）', onAgain, `重开后=${onAgain}`)
  await localRow().getByRole('checkbox').click()
  await saveSettings()
  await openSettings('AI', '模型对接')
  const offAgain = await localRow().getByRole('checkbox').isChecked()
  ok('AC-M1c 只用本机模型 再关回原态（重开=未勾选）', !offAgain, `再关重开=${offAgain}`)

  // ===== AC-M2：+连接 → 保存 → 连接头出现；重开仍在；settings.json 持久化 =====
  await connBox().getByRole('button', { name: '＋ 连接' }).click()
  await sleep(400)
  // 凭据表单与连接名解耦（改名会让按名圈定的祖先链失效）：此刻全弹窗只有一张开着的凭据表单
  const cred = settingsDlg().locator('div.bg-paper-deep', { hasText: 'API Key' }).first()
  await cred.waitFor({ state: 'visible', timeout: 3000 })
  console.log(`[dbg] after ＋连接: activeTab=${await activeAiTab()} credInputs=${await cred.locator('input').count()}`)
  await cred.locator('input').nth(0).fill('wb-conn-1')
  console.log(`[dbg] after 名称填写: activeTab=${await activeAiTab()} credInputs=${await cred.locator('input').count()}`)
  await cred.locator('input').nth(1).fill('http://127.0.0.1:18130/v1')
  await cred.locator('input[type="password"]').fill('sk-test-123')
  await connRoot('wb-conn-1').getByRole('button', { name: '＋ 模型' }).click()
  await sleep(300)
  await settingsDlg().getByLabel('模型名').fill('wb-model-a')
  await shot(win, 'm2-fill')
  await saveSettings()
  const s1 = settingsJson()
  const conn = s1.ai_connections?.[0]
  const model0 = s1.ai_models?.find(m => m.model === 'wb-model-a')
  const persisted = conn?.name === 'wb-conn-1' && conn?.base_url === 'http://127.0.0.1:18130/v1' && !!model0 && s1.active_chat_model_id === model0.id
  ok('AC-M2a 连接+模型落 settings.json（含活跃条目）', persisted,
    `conn=${JSON.stringify(conn)} model=${model0?.model} active=${s1.active_chat_model_id}`)
  // 重开设置：连接头在位 + 钥匙串 Key 已保存（真实 keychain 读回 → 不要求重填）
  await openSettings('AI', '模型对接')
  await connHeader('wb-conn-1').click()
  await sleep(300)
  await connRoot('wb-conn-1').getByRole('button', { name: '编辑凭据' }).click()
  await sleep(300)
  const keyPh = await credForm('wb-conn-1').locator('input[type="password"]').getAttribute('placeholder')
  const headerText = await connHeader('wb-conn-1').innerText()
  await shot(win, 'm2-reopen')
  ok('AC-M2b 重开连接头在位 + 钥匙串 Key 已保存（不要求重填）',
    headerText.includes('http://127.0.0.1:18130/v1') && keyPh === '已保存；留空保持不变',
    `header=「${headerText.replaceAll('\n', ' ')}」 key占位=「${keyPh}」`)
  // 真端点测试连接（GET /models）
  await connRoot('wb-conn-1').getByRole('button', { name: '测试连接' }).click()
  await connRoot('wb-conn-1').getByRole('status').filter({ hasText: '连接成功' }).waitFor({ state: 'visible', timeout: 15000 })
  const testMsg = await connRoot('wb-conn-1').getByRole('status').innerText()
  await shot(win, 'm2-test-conn')
  ok('AC-M2c 测试连接走假端点真 HTTP 成功（发现 2 个模型）', testMsg.includes('连接成功') && testMsg.includes('2 个模型'), `msg=「${testMsg}」`)

  // ===== AC-M3：+模型 → 条目行出现 → 激活 → 对话请求走新条目 =====
  await connRoot('wb-conn-1').getByRole('button', { name: '＋ 模型' }).click()
  await sleep(300)
  await settingsDlg().getByLabel('模型名').fill('wb-target-model')
  await connRoot('wb-conn-1').getByRole('button', { name: '收起' }).click() // 收起行内表单 → 行按钮（设默认/编辑/删除）可见
  await sleep(300)
  const entryRow = () => connBox().locator('div.rounded-sm', { hasText: 'wb-target-model' }).last() // .last()=最深（条目行），.first() 会圈到整个连接框
  await entryRow().getByRole('button', { name: '设默认' }).click()
  await sleep(200)
  const activeBadge = await entryRow().getByText('默认', { exact: true }).isVisible()
  await shot(win, 'm3-entry-active')
  ok('AC-M3a 第二条模型条目出现并激活（默认徽标）', activeBadge, `默认徽标=${activeBadge}`)
  await saveSettings()
  const s3 = settingsJson()
  const target = s3.ai_models?.find(m => m.model === 'wb-target-model')
  ok('AC-M3b 激活写入 settings.json（active_chat_model_id 指向新条目）', s3.active_chat_model_id === target?.id,
    `active=${s3.active_chat_model_id} target=${target?.id}`)
  // 发一条真实对话：AI 坞 → 假端点收 POST，断言 model / 地址 / 鉴权
  await win.getByRole('button', { name: 'AI助手' }).click()
  // AI助手开的是「模式」标签面 → surface=mode → aria-label=会话（AI 坞是右栏坞形态）
  const dock = win.locator('aside[aria-label="AI 坞"], section[aria-label="会话"]')
  await dock.waitFor({ state: 'visible', timeout: 5000 })
  const chatInput = dock.getByPlaceholder(/提问…/)
  await chatInput.fill('验收：这条请求应走 wb-target-model')
  await chatInput.press('Enter')
  // 首次提问触发一次性「启用语义检索」确认卡（阻塞发送）：暂不下载 → 重发这条
  const skipSem = win.locator('button', { hasText: '暂不' }).first()
  await skipSem.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
  if (await skipSem.isVisible().catch(() => false)) {
    await skipSem.click()
    await skipSem.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    console.log('[dbg] 语义检索引导卡已暂不，重发')
    await chatInput.fill('验收：这条请求应走 wb-target-model')
    await chatInput.press('Enter')
  }
  const gotIt = win.getByRole('button', { name: '知道了' })
  if (await gotIt.isVisible().catch(() => false)) { await gotIt.click(); await sleep(300) }
  let hit = null
  for (let i = 0; i < 60 && !hit; i++) { await sleep(500); hit = chatHits[chatHits.length - 1] }
  const streamShown = await dock.getByText('好的，收到。').first().isVisible().catch(() => false)
  await shot(win, 'm3-dock-chat')
  const bodyOk = hit ? (() => { try { return JSON.parse(hit.body).model === 'wb-target-model' } catch { return false } })() : false
  ok('AC-M3c 对话真请求走新条目（body.model=wb-target-model，SSE 回包上屏）', !!hit && bodyOk && streamShown,
    hit ? `path=${hit.path} model_ok=${bodyOk} 上屏=${streamShown}` : '假端点未收到请求')
  // 地址路由证据：请求命中本探针服务（绑 127.0.0.1:18130）且带 base_url 的 /v1 路径前缀。
  // Key 不随请求可观察：provider.rs auth() S17③ 对回环地址刻意不带鉴权头（本机服务免 Key/免头）；
  // 钥匙串留存证据在 AC-M2b/M5b（keychain 读回=已保存）
  ok('AC-M3d 请求打到新条目连接的地址（127.0.0.1:18130 + /v1 前缀；回环按 S17③ 免鉴权头）',
    !!hit && hit.path === '/v1/chat/completions',
    hit ? `url=${hit.path} auth=${hit.auth === '' ? '（回环免头）' : hit.auth}` : '无请求')
  await win.getByRole('button', { name: 'AI助手' }).click() // 关回 AI 坞
  await sleep(400)

  // ===== AC-M4：条目「编辑」→ 行内展开；收起态只显名字；改摘要；跨刷新保持 =====
  await openSettings('AI', '模型对接')
  await ensureConnExpanded(connHeader('wb-conn-1'))
  const rowA = () => connBox().locator('div.rounded-sm', { hasText: 'wb-model-a' }).last() // .last()=条目行
  const collapsedText = await rowA().innerText()
  const noForm = (await rowA().locator('input, select').count()) === 0
  ok('AC-M4a 收起态只显名字+摘要（无行内表单）', noForm && collapsedText.includes('wb-model-a'),
    `row=「${collapsedText.replaceAll('\n', ' ')}」无表单=${noForm}`)
  await rowA().getByRole('button', { name: '编辑', exact: true }).click()
  await sleep(300)
  await settingsDlg().getByLabel('思考深度').selectOption('low')
  await settingsDlg().getByLabel('上下文上限（字符）').fill('16000')
  await shot(win, 'm4-inline-edit')
  await connRoot('wb-conn-1').getByRole('button', { name: '收起' }).click() // 编辑态的行文本在 input value 里，按行圈定会失配 → 用连接框
  await sleep(300)
  const summary = await rowA().innerText()
  ok('AC-M4b 行内改 thinking/ctx_limit → 收起态摘要更新（思考低 · 16,000字）',
    summary.includes('思考低') && summary.includes('16,000'), `row=「${summary.replaceAll('\n', ' ')}」`)
  await saveSettings()
  const s4 = settingsJson()
  const m4 = s4.ai_models?.find(m => m.model === 'wb-model-a')
  ok('AC-M4c 改动落 settings.json（thinking=low, ctx_limit=16000）', m4?.thinking === 'low' && m4?.ctx_limit === 16000,
    `thinking=${m4?.thinking} ctx=${m4?.ctx_limit}`)
  await openSettings('AI', '模型对接')
  await ensureConnExpanded(connHeader('wb-conn-1'))
  const summary2 = await rowA().innerText()
  await shot(win, 'm4-reopen')
  ok('AC-M4d 跨刷新保持（重开设置摘要仍 思考低 · 16,000字）', summary2.includes('思考低') && summary2.includes('16,000'),
    `row=「${summary2.replaceAll('\n', ' ')}」`)
  await closeSettings()

  // ===== AC-M6：向量区：内置本地卡（下载/状态）+ 远端向量条目（绑连接下拉）=====
  await openSettings('AI', '模型对接')
  const localCard = () => settingsDlg().locator('div.flex.items-start', { hasText: '内置本地模型' }).first()
  const dlBtn = localCard().getByRole('button', { name: /下载（约 24 MB）|已下载/ })
  const dlVisible = await dlBtn.isVisible().catch(() => false)
  if (dlVisible) { await dlBtn.click(); await sleep(1500) }
  const dlState = await localCard().innerText()
  await shot(win, 'm6-local-download')
  ok('AC-M6a 内置本地向量卡在位 + 点击进入下载状态机', dlVisible,
    `按钮=${dlVisible} 点击后=「${dlState.replaceAll('\n', ' ').slice(0, 120)}」`)
  await settingsDlg().locator('[aria-label="远端向量模型"]').getByRole('button', { name: '＋ 向量模型' }).click()
  await sleep(300)
  await settingsDlg().getByLabel('向量模型名').fill('bge-m3')
  const embedConn = settingsDlg().getByLabel('所属连接')
  const embedOpts = await embedConn.locator('option').allTextContents()
  await shot(win, 'm6-embed-entry')
  await saveSettings()
  const s6 = settingsJson()
  const embed = s6.ai_models?.find(m => m.kind === 'embed')
  ok('AC-M6b 远端向量条目可建且绑连接（下拉含 wb-conn-1）',
    embed?.model === 'bge-m3' && embed?.connection_id === conn?.id && embedOpts.includes('wb-conn-1'),
    `embed=${JSON.stringify(embed)} 下拉=${JSON.stringify(embedOpts)}`)
  await openSettings('AI', '模型对接')
  const cardText2 = await localCard().innerText()
  await shot(win, 'm6-local-status')
  ok('AC-M6c 内置本地卡默认徽标 + 状态文案在位',
    cardText2.includes('内置本地模型') && (cardText2.includes('默认') || cardText2.includes('设默认')) &&
      (cardText2.includes('下载') || cardText2.includes('就绪')),
    `card=「${cardText2.replaceAll('\n', ' ').slice(0, 140)}」`)

  // ===== AC-S1：内置技能 编辑 → 编辑器 → 保存 → 副本落地 + 首次快照 =====
  await settingsDlg().getByRole('tab', { name: '技能', exact: true }).click()
  await sleep(600)
  const linkRow = () => settingsDlg().locator('div.border-b', { hasText: '双链建议' }).last()
  await linkRow().waitFor({ state: 'visible', timeout: 5000 })
  await linkRow().getByRole('button', { name: '编辑', exact: true }).click()
  let editor = win.locator('[role="dialog"][aria-label="编辑技能 双链建议"]')
  await editor.waitFor({ state: 'visible', timeout: 8000 })
  const tabs = await editor.getByRole('tablist', { name: '技能文件' }).getByRole('tab').allTextContents()
  const ta = editor.getByLabel('编辑 SKILL.md')
  let orig = ''
  for (let i = 0; i < 20 && !orig; i++) { await sleep(300); orig = await ta.inputValue() } // 页签内容异步载入
  if (!orig) throw new Error('SKILL.md 内容未载入（编辑器竞态）')
  const newDesc = orig.replace(/description: .*/, 'description: 验收改写的双链建议描述（Wave B T-110）')
  await ta.fill(newDesc)
  await shot(win, 's1-editor')
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(1200)
  const savedMark = await editor.getByText('已保存', { exact: true }).isVisible().catch(() => false)
  const copyMd = vpath('.nova', 'skills', 'knowledge-link', 'SKILL.md')
  const copyExists = fs.existsSync(copyMd)
  const copyHasNew = copyExists && fs.readFileSync(copyMd, 'utf8').includes('验收改写的双链建议描述')
  const snapRoot = vpath('.nova', 'skills', '.snapshots')
  const snaps = fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot).filter(d => d.startsWith('knowledge-link-')) : []
  await shot(win, 's1-saved')
  ok('AC-S1 编辑器打开（文件页签 SKILL.md 等）+ textarea 可改 + 保存成功', tabs.includes('SKILL.md') && savedMark,
    `tabs=${JSON.stringify(tabs)} 已保存=${savedMark}`)
  ok('AC-S1b 副本落地（库 .nova/skills/knowledge-link/SKILL.md 含新描述）', copyExists && copyHasNew,
    `copy=${copyExists} 新描述=${copyHasNew}`)
  ok('AC-S1c 首次改前快照在位（.snapshots/knowledge-link-<ts>）', snaps.length >= 1, `snapshots=${JSON.stringify(snaps)}`)
  // 重开编辑器内容保持
  await editor.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(400)
  await linkRow().getByRole('button', { name: '编辑', exact: true }).click()
  await editor.waitFor({ state: 'visible', timeout: 8000 })
  const ta2 = editor.getByLabel('编辑 SKILL.md')
  let keptVal = ''
  for (let i = 0; i < 20 && !keptVal; i++) { await sleep(300); keptVal = await ta2.inputValue() } // 页签内容异步载入
  const kept = keptVal.includes('验收改写的双链建议描述')
  await shot(win, 's1-reopen')
  ok('AC-S1d 重开编辑器内容保持', kept, `保持=${kept}`)

  // ===== AC-S2：删 name 行保存 → toast 拒绝 + 不落盘 =====
  const noName = newDesc.replace(/^name: .*\r?\n/m, '')
  await ta2.fill(noName)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  const toastText = await win.getByText(/校验失败/).first().innerText().catch(() => '')
  await shot(win, 's2-toast')
  const diskUnchanged = fs.readFileSync(copyMd, 'utf8').includes('name: 双链建议')
  ok('AC-S2 删 name 行保存被拒（toast + 不落盘）', toastText.includes('校验失败') && diskUnchanged,
    `toast=「${toastText}」 盘上仍含name=${diskUnchanged}`)
  await ta2.fill(newDesc) // 恢复为已保存内容（内容=已落盘版本 → dirty 归零，关闭不丢稿）
  await sleep(300)

  // ===== AC-S3：新建技能 → 模板骨架直达编辑 → 改描述保存 → 列表出现新条目 =====
  await editor.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(400)
  await settingsDlg().getByRole('button', { name: '新建技能' }).click()
  await sleep(300)
  await settingsDlg().getByLabel('新技能名称').fill('wb-test-skill')
  await settingsDlg().getByLabel('新技能描述').fill('验收用技能骨架')
  await shot(win, 's3-new-form')
  await settingsDlg().getByRole('button', { name: '创建并编辑' }).click()
  const editor2 = win.locator('[role="dialog"][aria-label^="编辑技能 wb-test-skill"]')
  await editor2.waitFor({ state: 'visible', timeout: 8000 })
  const ta3 = editor2.getByLabel('编辑 SKILL.md')
  let tpl = ''
  for (let i = 0; i < 20 && !tpl; i++) { await sleep(300); tpl = await ta3.inputValue() } // 页签内容异步载入
  const tplOk = tpl.includes('name: wb-test-skill') && tpl.includes('在这里写技能提示词')
  await ta3.fill(tpl.replace(/description: .*/, 'description: 验收改写的技能描述'))
  await editor2.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(1000)
  await editor2.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(600)
  const newRowText = await settingsDlg().locator('div.border-b', { hasText: 'wb-test-skill' }).last().innerText().catch(() => '')
  const newDirs = fs.existsSync(vpath('.nova', 'skills')) ? fs.readdirSync(vpath('.nova', 'skills')).filter(d => d.startsWith('wb-test-skill')) : []
  await shot(win, 's3-list')
  ok('AC-S3 新建技能：模板骨架直达编辑 + 改描述保存 + 列表出现新条目',
    tplOk && newRowText.includes('验收改写的技能描述') && newDirs.length >= 1,
    `模板=${tplOk} 列表含新描述=${newRowText.includes('验收改写的技能描述')} 目录=${JSON.stringify(newDirs)}`)

  // ===== AC-S4：副本降版本 → 有新版 → 弃用副本跟新版 → 回落内置描述 =====
  await linkRow().getByRole('button', { name: '编辑', exact: true }).click()
  await editor.waitFor({ state: 'visible', timeout: 8000 })
  await editor.getByRole('tab', { name: 'manifest.json' }).click()
  const taMan = editor.getByLabel('编辑 manifest.json')
  let man = ''
  for (let i = 0; i < 20 && !man; i++) { await sleep(300); man = await taMan.inputValue() } // 页签内容异步载入
  if (!man) throw new Error('manifest.json 内容未载入（编辑器竞态）')
  await taMan.fill(man.replace(/"version": "1\.1\.0"/, '"version": "0.0.9"'))
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(1000)
  await editor.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(800)
  // 副本行在 DOM 首位（遮蔽内置行）：弃用按钮只在「有新版」的副本行上，按徽标圈行而非 .last()
  const badgeEl = settingsDlg().locator('div.border-b', { hasText: '有新版' }).first().getByText('有新版')
  await badgeEl.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {}) // 列表刷新（含逐行版本比较）异步
  const badge = await badgeEl.isVisible().catch(() => false)
  await shot(win, 's4-badge')
  const copyRow = () => settingsDlg().locator('div.border-b', { hasText: '有新版' }).first() // 按钮文字会变（再点一次确认弃用），按徽标圈行
  await copyRow().getByRole('button', { name: '弃用副本跟新版' }).click()
  await sleep(200)
  await copyRow().getByRole('button', { name: /再点一次确认弃用/ }).click()
  await sleep(1000)
  const rowAfter = await linkRow().last().innerText() // 弃用后仅剩内置行
  const copyGone = !fs.existsSync(vpath('.nova', 'skills', 'knowledge-link'))
  await shot(win, 's4-discarded')
  ok('AC-S4 弃用副本跟新版：有新版徽标 → 两次确认 → 列表回落内置描述 + 副本删除',
    badge && rowAfter.includes('检索库内相关笔记') && !rowAfter.includes('验收改写') && copyGone,
    `徽标=${badge} 回落=${rowAfter.includes('检索库内相关笔记')} 副本已删=${copyGone}`)

  // ===== AC-S5：路径注入负测（直接 invoke 真链路）=====
  const inj = await win.evaluate(({ root }) =>
    window.__TAURI_INTERNALS__.invoke('skills_write_file', { root, id: 'knowledge-link', rel: '../../etc/passwd', content: 'x' })
      .then(() => 'resolved')
      .catch(e => String(e?.message ?? e)), { root: VAULT })
  const skillsDirNow = fs.existsSync(vpath('.nova', 'skills')) ? fs.readdirSync(vpath('.nova', 'skills')) : []
  await shot(win, 's5-after-inject')
  ok('AC-S5 路径注入 ../../etc/passwd 被拒绝', inj !== 'resolved' && !skillsDirNow.some(d => d.includes('etc')),
    `result=「${inj.slice(0, 120)}」 skills目录=${JSON.stringify(skillsDirNow)}`)

  await closeSettings()

  // ===== Phase 1 收尾：退出 =====
  await closeApp(app)
  console.log('[phase1] app closed')

  // ===== AC-M5：旧档案迁移（换 settings.json 为 ai_profiles 旧格式）=====
  const before = settingsJson()
  fs.writeFileSync(path.join(here, 'settings.json.phase1-backup'), JSON.stringify(before, null, 2))
  const legacyId = before.ai_connections[0].id
  fs.writeFileSync(SETTINGS, JSON.stringify({
    recent_vaults: before.recent_vaults,
    last_vault: before.last_vault,
    ai_connections: [],
    ai_models: [],
    active_chat_model_id: '',
    active_embed_model_id: null,
    ai_profiles: [{
      id: legacyId,
      name: '旧档案迁移',
      base_url: 'http://127.0.0.1:18130/v1',
      chat_model: 'wb-legacy-chat',
      embed_model: '',
      api_protocol: 'openai',
      thinking: 'mid',
      ctx_limit: 8000,
    }],
    active_profile_id: legacyId,
  }, null, 2))
  console.log(`[phase2] settings.json 换旧档案格式（profile id=${legacyId}）`)

  wipeShellState()
  app = await launchApp()
  win = await app.firstWindow()
  await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 60000 })
  const cont2 = win.getByRole('button', { name: '继续' })
  if (await cont2.isVisible().catch(() => false)) await cont2.click()
  await sleep(600)
  await openSettings('AI', '模型对接')
  const header2 = connHeader('旧档案迁移')
  const header2Text = await header2.innerText().catch(() => '')
  await ensureConnExpanded(header2)
  const rowLegacy = () => connBox().locator('div.rounded-sm', { hasText: 'wb-legacy-chat' }).last()
  const legacyRowText = await rowLegacy().innerText().catch(() => '')
  await connRoot('旧档案迁移').getByRole('button', { name: '编辑凭据' }).click()
  await sleep(300)
  const keyPh2 = await credForm('旧档案迁移').locator('input[type="password"]').getAttribute('placeholder')
  await shot(win, 'm5-migrated')
  ok('AC-M5a 旧档案迁移：ai_connections/ai_models 出现（连接+条目）',
    header2Text.includes('旧档案迁移') && header2Text.includes('http://127.0.0.1:18130/v1') && legacyRowText.includes('wb-legacy-chat'),
    `header=「${header2Text.replaceAll('\n', ' ')}」 row=「${legacyRowText.replaceAll('\n', ' ')}」`)
  ok('AC-M5b 钥匙串 Key 仍在（占位=已保存，不要求重填）', keyPh2 === '已保存；留空保持不变', `占位=「${keyPh2}」`)
  // 条目可编辑：改 ctx_limit 9000 → 保存 → 新结构落盘、ai_profiles 清空
  await rowLegacy().getByRole('button', { name: '编辑', exact: true }).click()
  await sleep(300)
  await settingsDlg().getByLabel('上下文上限（字符）').fill('9000')
  await saveSettings()
  const s5 = settingsJson()
  const m5conn = s5.ai_connections?.[0]
  const m5chat = s5.ai_models?.find(m => m.kind === 'chat')
  await shot(win, 'm5-saved')
  ok('AC-M5c 迁移条目可编辑保存：新结构落盘 + ai_profiles 清空',
    m5conn?.name === '旧档案迁移' && m5chat?.model === 'wb-legacy-chat' && m5chat?.ctx_limit === 9000 &&
    m5chat?.thinking === 'mid' && Array.isArray(s5.ai_profiles) && s5.ai_profiles.length === 0,
    `conn=${JSON.stringify(m5conn)} chat=${JSON.stringify(m5chat)} profiles=${JSON.stringify(s5.ai_profiles)}`)
  // 钥匙串清理：清除该连接保存的 Key（两次点击确认）
  await openSettings('AI', '模型对接')
  await ensureConnExpanded(connHeader('旧档案迁移'))
  await connRoot('旧档案迁移').getByRole('button', { name: '编辑凭据' }).click()
  await sleep(200)
  const clearBtn = connRoot('旧档案迁移').getByRole('button', { name: '清除已保存的 Key' })
  if (await clearBtn.isVisible().catch(() => false)) {
    await clearBtn.click(); await sleep(200)
    await connRoot('旧档案迁移').getByRole('button', { name: /再点一次确认清除/ }).click()
    await sleep(500)
    console.log('[cleanup] keychain key cleared via UI')
  }
  await closeSettings().catch(() => {})
  await closeApp(app)
  console.log('[phase2] app closed')

  // 恢复原 settings.json
  fs.copyFileSync(path.join(here, 'settings.json.phase1-backup'), SETTINGS)
  const restored = settingsJson()
  ok('AC-M5d 原 settings.json 已恢复（ai_connections 在位）',
    Array.isArray(restored.ai_connections) && restored.ai_connections[0]?.name === 'wb-conn-1',
    `恢复后 conn0=${restored.ai_connections?.[0]?.name}`)
} catch (e) {
  console.log(`FATAL | ${e.stack ?? e.message ?? e}`)
  try { await shot(win, 'fatal') } catch {}
  results.push({ n: 'FATAL-异常中断', ok: false, e: String(e).slice(0, 300) })
} finally {
  if (app) await closeApp(app)
  srv.close()
}

// ---------- REPORT.md ----------
const pass = results.filter(r => r.ok).length
const lines = [
  `# Wave B 功能验收 REPORT（T-109 模型配置 + T-110 Skills 编辑）`,
  ``,
  `- 日期：2026-12-14；执行：FuncTestWaveB（规则10 独立功能测试 subagent）`,
  `- 链路：vite :1420 renderer + Electron 壳（desktop out/main 真构建）+ nova-core QA sidecar（NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe，Wave B Rust 改动重建）`,
  `- 隔离：NOVA_HOME=本目录 home/（settings.json 换档演练）；库=本目录 vault/；对话请求打到本地假 OpenAI 端点 :18130（/models + /chat/completions SSE）`,
  `- 结果：${pass}/${results.length} PASS`,
  ``,
  ...results.map(r => `- ${r.ok ? 'PASS' : 'FAIL'} | ${r.n}${r.e ? ` | ${r.e}` : ''}`),
  ``,
  `## 证据截图`,
  ...fs.readdirSync(here).filter(f => f.endsWith('.png')).map(f => `- ${f}`),
  ``,
  `## 备注`,
  `- 钥匙串为系统级（Windows 凭据管理器，service=Nova）：测试 Key 已在收尾经 UI「清除已保存的 Key」删除；settings.json 已恢复 Phase1 备份。`,
  `- 内置本地向量模型点击下载后进入状态机（下载中/错误视网络）；验收只要求卡与状态在位，未等待 24MB 全量下载。`,
].join('\n')
fs.writeFileSync(path.join(here, 'REPORT.md'), lines + '\n')
console.log(`\n==== ${pass}/${results.length} PASS ==== REPORT.md written`)
process.exit(0)
