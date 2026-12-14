// Wave C 功能验收 Phase 1（FuncTestWaveC 2026-12-14）：T-111 工作流引擎 + T-117 反馈选填
// 真实链路：vite :1420（renderer，需先起）+ Electron 壳（desktop out/main 真构建）+ nova-core QA sidecar
// （NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe）+ 本地假端点 :18130（OpenAI 兼容 + 假飞书 + 测试网页）。
// 隔离 NOVA_HOME = 本目录 home/（自 waveb home 克隆，换库指向 + MCP server 注册 nova-qa + 目录发现技能 wavec-echo）。
// 运行：node verify/run-wavec-1214/wavec.mjs   （先另起 vite：cd app && pnpm exec vite）
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import http from 'node:http'
import fs from 'node:fs'
import { execSync } from 'node:child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const VAULT = path.join(here, 'vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const OUTBOX = path.join(HOME, 'feedback-outbox.jsonl')
const QA_CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const QA_MCP = 'D:/navo-target-qa/debug/nova-mcp.exe'
const FEEDBACK_CFG = JSON.stringify({
  app_id: 'cli-wavec', app_secret: 'sec-wavec', bitable_app_token: 'APPWAVEC', bitable_table_id: 'TBLWAVEC',
  group_webhook: '', open_base: 'http://127.0.0.1:18130/feishu',
})
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `${name}.png`), timeout: 10000 }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }
const closeApp = async (handle) => {
  await Promise.race([handle.close().catch(() => {}), sleep(20000)])
  try { execSync('taskkill /IM electron.exe /T /F', { stdio: 'ignore' }) } catch {}
  await sleep(1500)
}

// ---------- 环境准备：克隆 waveb home（模型/技能/连接配置）→ 换库指向 + 注册 nova-qa MCP ----------
fs.rmSync(HOME, { recursive: true, force: true })
fs.cpSync(path.join(repo, 'verify', 'archive', 'run-waveb-1214', 'home'), HOME, { recursive: true })
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
settings.recent_vaults = [VAULT]
settings.last_vault = VAULT
delete settings.last_doc
delete settings.tab_layout
settings.mcp = {
  servers: [{
    name: 'nova-qa', transport: 'stdio', command: QA_MCP, args: ['--vault', VAULT], url: '',
    env: { NOVA_HOME: HOME.replaceAll('\\', '/') }, enabled: true,
    allowed_tools: { search_knowledge: 'read' }, tool_hashes: {},
  }],
}
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2))
try { fs.rmSync(OUTBOX, { force: true }) } catch {}

// ---------- 库种子：笔记 + 旧技能编排 json（好/坏各一，AC-W5）；库整目录清零防跨运行残留 ----------
fs.rmSync(VAULT, { recursive: true, force: true })
const seedNote = (rel, text) => {
  fs.mkdirSync(path.join(VAULT, path.dirname(rel)), { recursive: true })
  fs.writeFileSync(path.join(VAULT, rel), text)
}
seedNote('pages/量子纠缠入门.md', '# 量子纠缠入门\n\n量子纠缠是两个粒子共享同一量子态的现象，测量其一立刻影响另一个的测量结果。\n\n本文用于 Wave C 工作流 MCP 检索与脚本抓取验收的种子笔记。')
const wfDir = path.join(VAULT, '.nova', 'workflows')
fs.mkdirSync(wfDir, { recursive: true })
fs.writeFileSync(path.join(wfDir, 'legacy-daily.json'), JSON.stringify({
  name: '旧编排-每日', runtime: 'cli:darwin-1',
  steps: [{ skill: 'knowledge-summary', params: { topic: '量子纠缠' }, as: 'out1' }],
}, null, 2))
fs.writeFileSync(path.join(wfDir, 'broken.json'), '{ 这不是 json ')

// ---------- 技能种子：目录发现技能（manifest inputs 声明 → 参数值可进提示词；内置技能未声明 inputs，参数仅留档） ----------
fs.mkdirSync(path.join(HOME, 'skills', 'wavec-echo', 'prompts'), { recursive: true })
fs.writeFileSync(path.join(HOME, 'skills', 'wavec-echo', 'SKILL.md'), '---\nname: WaveC 回声\ndescription: 原样复述材料关键句（Wave C 验收用目录发现技能）\ntriggers:\n  - 回声\n---\n')
fs.writeFileSync(path.join(HOME, 'skills', 'wavec-echo', 'manifest.json'), JSON.stringify({
  schema_version: '1.0', id: 'wavec-echo', name: 'WaveC 回声', version: '1.0.0',
  entry: { type: 'prompt', file: 'prompts/main.md' },
  inputs: [
    { name: 'content', label: '材料内容', type: 'textarea' },
    { name: 'material', label: '素材', type: 'textarea' },
  ],
}, null, 2))
fs.writeFileSync(path.join(HOME, 'skills', 'wavec-echo', 'prompts', 'main.md'), '回声任务：原样保留材料里的关键句，不增删不改写。材料开始：{{content}}{{material}}材料结束。')
// skills/ 目录 = 设置安装位（非目录自动发现根）：新技能需在 skills-state.json 置启用（设置-技能的启用等价物）
const skillState = JSON.parse(fs.readFileSync(path.join(HOME, 'skills-state.json'), 'utf8'))
skillState.enabled['wavec-echo'] = true
skillState.versions['wavec-echo'] = '1.0.0'
fs.writeFileSync(path.join(HOME, 'skills-state.json'), JSON.stringify(skillState, null, 2))

// ---------- 假端点 :18130：OpenAI 兼容（SSE，1.8s 延迟看实时状态）+ 假飞书 + 测试网页 ----------
const chatHits = []   // { body }
const feishuTokenHits = []
const bitableHits = [] // { fields, auth }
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
      chatHits.push({ body: raw })
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = (delta, finish) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-wc', object: 'chat.completion.chunk', created: 1700000000, model: 'wb-target-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        chunk({ role: 'assistant', content: '好的，收到。' }, null)
        chunk({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      }, 1800)
      return
    }
    if (req.method === 'POST' && req.url.endsWith('/auth/v3/tenant_access_token/internal')) {
      feishuTokenHits.push(raw)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tt-wavec' }))
      return
    }
    if (req.method === 'POST' && req.url.includes('/bitable/v1/apps/') && req.url.includes('/records')) {
      let fields = null
      try { fields = JSON.parse(raw) } catch {}
      bitableHits.push({ fields, auth: req.headers.authorization ?? '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { record: { record_id: 'rec1' } } }))
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/page')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>量子纠缠实验观察</title></head><body><nav>站点导航 首页 产品 广告链接</nav><article><h1>量子纠缠实验观察</h1><p>波函数坍缩现场记录：实验组在低温腔内观测到纠缠对自旋反相关，置信度 5σ。</p><p>正文第二段：测试网页由 Wave C 探针提供，用于 readability 正文抽取。</p></article><footer>版权所有 页脚</footer></body></html>`)
      return
    }
    res.writeHead(404); res.end('{}')
  })
})
await new Promise(r => srv.listen(18130, '127.0.0.1', r))
console.log('[fake] :18130 ready（openai + feishu + page）')

// ---------- Electron 壳 ----------
// userData 隔离到本目录：安装版 Nova.exe 正在运行时共享 %APPDATA%\nova-desktop 会撞单实例锁（2026-12-14 实测）
const ELECTRON_USERDATA = path.join(here, 'electron-userdata')
try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }) } catch {}
let app = await _electron.launch({
  args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: QA_CORE, NOVA_FEEDBACK_CONFIG_JSON: FEEDBACK_CFG, ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
let win = await app.firstWindow()
win.on('pageerror', e => console.log(`[pageerror] ${e}`))
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
console.log('[boot] renderer + vault ready')
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(800)
await shot(win, '0-boot')

const invoke = (expr) => win.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)
const settingsDlg = () => win.locator('[aria-modal="true"]').filter({ has: win.locator('nav[aria-label="设置分组"]') })
const closeSettings = async () => { await settingsDlg().getByRole('button', { name: '关闭', exact: true }).click(); await settingsDlg().waitFor({ state: 'hidden', timeout: 5000 }) }
const openAutomation = async () => {
  await win.locator('nav[aria-label="工作模式"] button[aria-label="工作流"]').click()
  await win.locator('[aria-label="自动化视图"]').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(500)
}
const listRow = (name) => win.locator('[aria-label="工作流列表"] li').filter({ hasText: name })
const runViaUi = async (name) => {
  await listRow(name).getByRole('button', { name: '运行', exact: true }).click()
}
/** 等到终态（completed/failed/cancelled），返回终态 run（含 error）；超时返回 null */
const waitRunTerminal = async (wfId, timeoutMs) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const runs = await invoke(`['workflow_runs', { root: ${JSON.stringify(VAULT)} }]`)
    const hit = (runs ?? []).find(r => r.workflow_id === wfId && ['completed', 'failed', 'cancelled'].includes(r.state))
    if (hit) return hit
    await sleep(400)
  }
  return null
}
const nodeLogs = async (runId) => invoke(`['workflow_node_logs', { root: ${JSON.stringify(VAULT)}, runId: ${JSON.stringify(runId)} }]`)
/** MCP server 就绪轮询（autostart 后台连接，索引构建需数秒） */
const mcpReady = async (server, timeoutMs = 60000) => {
  const t0 = Date.now()
  let last = 'absent'
  let reconnects = 0
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await invoke(`['mcp_list_servers', {}]`)
      const s = (list ?? []).find(x => x.name === server)
      last = s ? `${s.state}:${String(s.detail ?? '').slice(0, 80)}` : 'absent'
      if (s && /ready|degraded/i.test(s.state)) return last
      // bootstrap 期连接失败（如索引库还没建）不会自愈：vault 开好后手动 reconcile 重连（设置-MCP 连接按钮同路）
      if (s && reconnects < 3 && Date.now() - t0 > 6000) {
        reconnects++
        await invoke(`['mcp_connect', { name: ${JSON.stringify(server)} }]`).catch(() => {})
        continue
      }
    } catch (e) { last = String(e).slice(0, 80) }
    await sleep(800)
  }
  return `timeout:${last}`
}

try {
  // ===== AC-W1：顶栏「工作流」入口 + 旧「技能编排」sub-tab 不存在 =====
  const wfBtn = win.locator('nav[aria-label="工作模式"] button[aria-label="工作流"]')
  ok('AC-W1a 顶栏「工作流」按钮在位', await wfBtn.isVisible(), `text=${(await wfBtn.textContent())?.trim()}`)
  ok('AC-W1b 旧「定时任务」入口已消失', (await win.locator('nav[aria-label="工作模式"] button[aria-label="定时任务"]').count()) === 0)
  await openAutomation()
  ok('AC-W1c 工作流视图打开（标题=工作流）', (await win.locator('[aria-label="自动化视图"] h2').textContent())?.trim() === '工作流')
  await win.getByRole('button', { name: '设置（Ctrl+,）' }).click()
  await settingsDlg().waitFor({ state: 'visible', timeout: 5000 })
  await sleep(400)
  const jbCount = await settingsDlg().getByText('技能编排').count()
  ok('AC-W1d 设置弹窗无「技能编排」sub-tab', jbCount === 0, `命中数=${jbCount}`)
  await shot(win, 'w1-settings-no-jinengbianpai')
  await closeSettings()

  // ===== AC-W5：legacy 迁移（首次 workflow_list 触发） =====
  await sleep(1500) // 视图已拉过一次列表（迁移已跑）；再核文件与库内定义
  ok('AC-W5a 旧编排出现在工作流列表', await listRow('旧编排-每日').first().isVisible())
  const wfList = await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)
  const legacyDef = (wfList ?? []).find(w => w.name === '旧编排-每日')
  const runtimeKept = legacyDef?.definition?.nodes?.some(n => n.type === 'skill_step' && String(n.params?.runtime ?? '') === 'cli:darwin-1')
  ok('AC-W5b runtime 字段保留进节点 params', runtimeKept, `params=${JSON.stringify(legacyDef?.definition?.nodes?.[1]?.params ?? null)}`)
  ok('AC-W5c 好定义 json 已删', !fs.existsSync(path.join(wfDir, 'legacy-daily.json')))
  ok('AC-W5d 坏 json 保留', fs.existsSync(path.join(wfDir, 'broken.json')))
  ok('AC-W5e 坏 json 不炸启动（视图仍可交互）', await win.getByRole('button', { name: '新建工作流' }).isVisible())
  await shot(win, 'w5-legacy-migrated')

  // ===== AC-W2：表单建「双技能步骤」工作流 → 运行 → 实时状态 → 运行史 =====
  await win.getByRole('button', { name: '新建工作流' }).click()
  const form = win.locator('[aria-label="新建工作流"]')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  await form.locator('[aria-label="工作流名称"]').fill('双技能链')
  await form.locator('[aria-label="节点类型-1"]').selectOption({ label: '技能步骤' })
  await form.locator('[aria-label="节点技能-1"]').selectOption({ label: '摘要提炼' })
  await form.locator('[aria-label="节点参数-1-params"]').fill('{"topic":"量子纠缠速览"}')
  const nodeLi = (i) => form.locator('[aria-label="节点序列"] li').nth(i)
  await nodeLi(1).locator('input[placeholder="如：digest"]').fill('sum')
  await form.locator('[aria-label="节点类型-2"]').selectOption({ label: '技能步骤' })
  await form.locator('[aria-label="节点技能-2"]').selectOption({ label: 'WaveC 回声' })
  await form.locator('[aria-label="节点参数-2-params"]').fill('{"material":"{{sum}}","content":"字面参数直填测试"}')
  await nodeLi(2).locator('input[placeholder="如：digest"]').fill('final')
  await shot(win, 'w2-create-form')
  await form.getByRole('button', { name: '保存工作流' }).click()
  await form.waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(600)
  ok('AC-W2a 工作流已保存并列出', await listRow('双技能链').isVisible())
  const wf2 = (await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)).find(w => w.name === '双技能链')
  const defOk = wf2?.definition?.trigger?.type === 'manual'
    && wf2.definition.nodes.filter(n => n.type === 'skill_step').length === 2
    && wf2.definition.nodes[1]?.output_key === 'sum' && wf2.definition.nodes[2]?.output_key === 'final'
  ok('AC-W2b 定义=manual 触发 + 两个 skill_step（含输出名）', defOk,
    `nodes=${JSON.stringify(wf2?.definition?.nodes?.map(n => `${n.type}:${n.output_key ?? ''}`))}`)
  let topicKept = null
  try { topicKept = JSON.parse(wf2?.definition?.nodes?.[1]?.params?.params ?? '{}').topic } catch {}
  ok('AC-W2b2 内置技能输入参数落定义（params.params JSON 含 topic）', topicKept === '量子纠缠速览',
    `n2.params=${JSON.stringify(wf2?.definition?.nodes?.[1]?.params)}`)

  // 实时状态采样：workflow_run 是同步命令，UI 列表在收尾才刷新——引擎端状态/节点日志即时可查（这层即「步骤实时状态」）
  const statesSeen = new Set()
  let midrunProgress = ''
  const sampler = (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        const runs = await invoke(`['workflow_runs', { root: ${JSON.stringify(VAULT)} }]`)
        const mine = (runs ?? []).filter(r => r.workflow_id === wf2.id)
        for (const r of mine) statesSeen.add(r.state)
        const active = mine.find(r => r.state === 'running' || r.state === 'created')
        if (active && !midrunProgress) {
          const ls = await nodeLogs(active.id)
          const done = (ls ?? []).filter(l => l.state === 'succeeded').length
          if (done > 0) midrunProgress = `已完成步骤=${done}/${(ls ?? []).length}（运行未结束时采样）`
        }
      } catch {}
      if (statesSeen.has('completed') || statesSeen.has('failed')) break
      await sleep(300)
    }
  })()
  await runViaUi('双技能链')
  await sampler
  const run2 = await waitRunTerminal(wf2.id, 60000)
  ok('AC-W2c 运行完成（manual 触发）', run2?.state === 'completed', run2?.error ?? '')
  ok('AC-W2d 步骤实时状态（引擎端状态机 created/running→completed 全采样到）', statesSeen.has('running') && statesSeen.has('completed'), `seen=${[...statesSeen].join(',')}`)
  ok('AC-W2d2 运行中节点日志逐步落库（前步成功即出现）', !!midrunProgress, midrunProgress)
  const logs2 = await nodeLogs(run2?.id ?? '')
  ok('AC-W2e 节点日志三节点全成功', logs2.length === 3 && logs2.every(l => l.state === 'succeeded'), `states=${logs2.map(l => l.state).join(',')}`)
  const hitLiteral = chatHits.some(h => h.body.includes('字面参数直填测试'))
  ok('AC-W2f 声明式技能参数进提示词（wavec-echo content 字面值 → 请求体；内置技能未声明 inputs=参数留档不渲染）', hitLiteral, `chat 请求数=${chatHits.length}`)
  const sumCarried = chatHits.filter(h => !h.body.includes('{{sum}}') && h.body.includes('材料开始') && h.body.includes('好的，收到。')).length >= 1
  ok('AC-W2g {{sum}} 模板解析：上一步产出进入下一步请求（wavec-echo 声明式参数）', sumCarried, `chat 请求数=${chatHits.length}`)
  ok('AC-W2h 执行历史区有记录', await win.locator('[aria-label="执行历史"] li').filter({ hasText: '双技能链' }).first().isVisible())
  await win.locator('[aria-label="执行历史"] li').filter({ hasText: '双技能链' }).first().getByRole('button').first().click()
  await sleep(600)
  ok('AC-W2i 节点日志上屏（展开可见）', (await win.locator('[aria-label="节点日志"] li').count()) >= 3)
  await shot(win, 'w2-run-history')

  // ===== AC-W4：mcp_tool 节点调 Hub 只读工具 =====
  const ensureView = async () => {
    if (!(await win.getByRole('button', { name: '新建工作流' }).isVisible().catch(() => false))) {
      console.log('[recover] 工作流视图失焦/失活，重新点顶栏入口')
      await win.locator('nav[aria-label="工作模式"] button[aria-label="工作流"]').click()
      await win.locator('[aria-label="自动化视图"]').waitFor({ state: 'visible', timeout: 15000 })
      await sleep(800)
    }
  }
  const section = async (label, fn) => {
    try { await fn() } catch (e) {
      console.log(`FAIL | ${label} 中断 | ${String(e).split('\n')[0]}`)
      results.push({ n: `${label}（中断）`, ok: false, e: String(e).slice(0, 200) })
      try { await ensureView() } catch {}
    }
  }
  await section('AC-W4', async () => {
  const readyInfo = await mcpReady('nova-qa')
  console.log(`[w4] nova-qa 连接态：${readyInfo}`)
  await ensureView()
  await win.getByRole('button', { name: '新建工作流' }).click()
  const form4 = win.locator('[aria-label="新建工作流"]')
  await form4.waitFor({ state: 'visible', timeout: 5000 })
  await form4.locator('[aria-label="工作流名称"]').fill('MCP检索链')
  await form4.locator('[aria-label="节点类型-1"]').selectOption({ label: 'MCP 工具' })
  await form4.locator('[aria-label="节点参数-1-server"]').fill('nova-qa')
  await form4.locator('[aria-label="节点参数-1-tool"]').fill('search_knowledge')
  await form4.locator('[aria-label="节点参数-1-arguments"]').fill('{"query":"量子纠缠"}')
  await form4.locator('[aria-label="节点序列"] li').nth(2).locator('[aria-label="节点删除-2"]').click()
  await sleep(200)
  await form4.getByRole('button', { name: '保存工作流' }).click()
  await form4.waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(600)
  const wf4 = (await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)).find(w => w.name === 'MCP检索链')
  await runViaUi('MCP检索链')
  const run4 = await waitRunTerminal(wf4.id, 60000)
  ok('AC-W4a mcp_tool 节点工作流运行完成', run4?.state === 'completed', `连接态=${readyInfo} err=${run4?.error ?? ''}`)
  if (run4?.state === 'completed') {
    const logs4 = await nodeLogs(run4.id)
    const out = JSON.stringify(logs4.find(l => l.node_type === 'mcp_tool')?.output ?? {})
    ok('AC-W4b Hub 工具回显输出（命中种子笔记）', out.includes('量子纠缠入门'), `out=${out.slice(0, 200)}`)
  } else {
    ok('AC-W4b Hub 工具回显输出（命中种子笔记）', false, '运行未完成')
  }
  await shot(win, 'w4-mcp-run')
  })

  // ===== AC-W3：script 节点真桌面壳沙箱 =====
  const scriptCode = [
    "const res = await fetch('http://127.0.0.1:18130/page')",
    "const html = await res.text()",
    "const art = await readArticle('http://127.0.0.1:18130/page')",
    "return { status: res.status, htmlLen: html.length, title: art.title, mdLen: art.markdown.length, excerpt: art.excerpt.slice(0, 60) }",
  ].join('\n')
  const createScriptWf = async (name, code, domains, keepThird = false) => {
    // 新建按钮是 toggle：表单残留时先点取消，否则直接点会把表单关掉
    if (await win.locator('[aria-label="新建工作流"]').isVisible().catch(() => false)) {
      await win.locator('[aria-label="新建工作流"]').getByRole('button', { name: '取消' }).click()
      await sleep(400)
    }
    await win.getByRole('button', { name: '新建工作流' }).click()
    const f = win.locator('[aria-label="新建工作流"]')
    if (!(await f.isVisible().catch(() => false))) { await win.getByRole('button', { name: '新建工作流' }).click(); await sleep(300) }
    await f.waitFor({ state: 'visible', timeout: 5000 })
    await f.locator('[aria-label="工作流名称"]').fill(name)
    await f.locator('[aria-label="节点类型-1"]').selectOption({ label: '脚本' })
    await f.locator('[aria-label="脚本代码-1"]').fill(code)
    if (domains) {
      await f.locator('[aria-label="添加白名单域名"]').fill(domains)
      await f.getByRole('button', { name: '添加', exact: true }).click()
    }
    // 纯脚本链只需 n1+n2：删掉默认第三个节点（空 create_task 运行时会报「任务名不能为空」）
    if (!keepThird) {
      await f.locator('[aria-label="节点序列"] li').nth(2).locator('[aria-label="节点删除-2"]').click()
      await sleep(200)
    }
    return f
  }
  await section('AC-W3 主链', async () => {
  await ensureView()
  // W3 主链：script（白名单）→ wavec-echo 消费 {{prev.output}}
  //（script 节点表单无输出名输入（仅技能步骤有）；下一步用 {{prev.output}} 引用即可，无需命名输出）
  const f3 = await createScriptWf('抓网页链', scriptCode, '127.0.0.1', true)
  await f3.locator('[aria-label="节点类型-2"]').selectOption({ label: '技能步骤' })
  await f3.locator('[aria-label="节点技能-2"]').selectOption({ label: 'WaveC 回声' })
  await f3.locator('[aria-label="节点参数-2-params"]').fill('{"content":"{{prev.output}}"}')
  await f3.getByRole('button', { name: '保存工作流' }).click()
  await f3.waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(600)
  const wf3 = (await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)).find(w => w.name === '抓网页链')
  const before = chatHits.length
  await runViaUi('抓网页链')
  const run3 = await waitRunTerminal(wf3.id, 60000)
  ok('AC-W3a script 节点（fetch+readability）工作流完成', run3?.state === 'completed', run3?.error ?? '')
  if (run3?.state === 'completed') {
    const logs3 = await nodeLogs(run3.id)
    const sOut = logs3.find(l => l.node_type === 'script')?.output ?? {}
    ok('AC-W3b 结构化输出：readability 正文入输出（title+markdown）', sOut.title === '量子纠缠实验观察' && Number(sOut.mdLen) > 50, `out=${JSON.stringify(sOut).slice(0, 220)}`)
    const tmplBody = chatHits.slice(before).find(h => h.body.includes('波函数坍缩现场记录'))
    ok('AC-W3c {{prev.output}} 进下一步请求（正文标记出现且模板已解析）', !!tmplBody && !tmplBody.body.includes('{{prev.output}}'))
  }
  await shot(win, 'w3-script-run')
  })

  await section('AC-W3 拒绝', async () => {
  await ensureView()
  // W3 拒绝：未加白名单域名
  const f3d = await createScriptWf('拒绝链', "return await (await fetch('http://127.0.0.1:18130/page')).text()", '')
  await f3d.getByRole('button', { name: '保存工作流' }).click()
  await f3d.waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(600)
  const wf3d = (await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)).find(w => w.name === '拒绝链')
  await runViaUi('拒绝链')
  const run3d = await waitRunTerminal(wf3d.id, 60000)
  ok('AC-W3d 未加白名单域名被拒（错误文案含「白名单」）', run3d?.state === 'failed' && /白名单/.test(run3d.error ?? ''), `state=${run3d?.state} err=${run3d?.error}`)
  await shot(win, 'w3-deny')
  })

  await section('AC-W3 超时', async () => {
  await ensureView()
  // W3 超时帽（短超时替代观察：worker vm 30s 同步帽 < 壳 60s 杀进程帽 + Rust 70s 等待帽）
  const f3t = await createScriptWf('超时链', 'while (true) {}', '')
  await f3t.getByRole('button', { name: '保存工作流' }).click()
  await f3t.waitFor({ state: 'hidden', timeout: 10000 })
  await sleep(600)
  const wf3t = (await invoke(`['workflow_list', { root: ${JSON.stringify(VAULT)} }]`)).find(w => w.name === '超时链')
  console.log('[w3] 超时链运行（预期 ~30s worker 同步帽）…')
  await runViaUi('超时链')
  const run3t = await waitRunTerminal(wf3t.id, 90000)
  ok('AC-W3e 超时帽生效（脚本被终止，节点失败）', run3t?.state === 'failed' && /timed out|超时/i.test(run3t.error ?? ''), `state=${run3t?.state} err=${run3t?.error}`)
  await shot(win, 'w3-timeout')
  })

  await section('AC-F', async () => {
  await ensureView()
  // ===== AC-F1/F2：反馈选填 =====
  // 传输层直证：绕开 UI 直发（含联系字段）→ 假飞书应收到 5 字段（定位丢参层级用）
  await invoke(`['feedback_submit', { content: 'WaveC 传输直证', contactName: '直呼', contactEmail: 'd@x.z' }]`)
  for (let i = 0; i < 20 && !(bitableHits.some(h => String(h?.fields?.fields?.content ?? '') === 'WaveC 传输直证')); i++) await sleep(500)
  const directHit = bitableHits.find(h => String(h?.fields?.fields?.content ?? '') === 'WaveC 传输直证')
  console.log(`[f-diag] 直发记录 keys=${JSON.stringify(Object.keys(directHit?.fields?.fields ?? {}))}`)
  const openFeedback = async () => {
    await win.locator('[aria-label="反馈"]').click()
    await win.locator('#nova-feedback-title').waitFor({ state: 'visible', timeout: 5000 })
    await sleep(300)
  }
  await openFeedback()
  ok('AC-F1a 两个选填输入在位', await win.locator('[aria-label="怎么称呼（选填）"]').isVisible() && await win.locator('[aria-label="联系邮箱（选填）"]').isVisible())
  ok('AC-F1b 利他说明句在位', await win.getByText('选填——留下称呼和邮箱，我们才能回访你反馈的问题', { exact: false }).first().isVisible())
  await shot(win, 'f1-dialog')
  await win.locator('textarea[aria-labelledby="nova-feedback-title"]').fill('Wave C 验收反馈：工作流引擎顺畅，右键集成符合预期。')
  await win.getByRole('button', { name: '提交', exact: true }).click()
  await win.getByText('已提交，感谢反馈', { exact: false }).first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  let f1Fields = null
  for (let i = 0; i < 30 && !f1Fields; i++) {
    await sleep(500)
    f1Fields = bitableHits.map(h => h?.fields?.fields).find(f => String(f?.content ?? '').includes('Wave C 验收反馈')) ?? null
  }
  ok('AC-F1c 假飞书收到恰 3 字段（content/version/created_at）',
    !!f1Fields && Object.keys(f1Fields).sort().join(',') === 'content,created_at,version',
    `fields=${JSON.stringify(f1Fields)}`)
  const outbox1 = fs.existsSync(OUTBOX) ? fs.readFileSync(OUTBOX, 'utf8').trim() : ''
  ok('AC-F1d 队列已清空（送达即剔行）', outbox1 === '', `outbox=${outbox1.slice(0, 120)}`)
  await shot(win, 'f1-submitted')

  await openFeedback()
  await win.locator('textarea[aria-labelledby="nova-feedback-title"]').fill('带联系方式的反馈。')
  await win.locator('[aria-label="怎么称呼（选填）"]').fill('小明')
  await win.locator('[aria-label="联系邮箱（选填）"]').fill('wavec@example.com')
  const preVals = await win.evaluate(`(() => ({ name: document.querySelector('[aria-label="怎么称呼（选填）"]')?.value, email: document.querySelector('[aria-label="联系邮箱（选填）"]')?.value }))()`)
  console.log(`[f2a] 提交前输入值=${JSON.stringify(preVals)}`)
  await win.getByRole('button', { name: '提交', exact: true }).click()
  let f2Fields = null
  for (let i = 0; i < 30 && !f2Fields; i++) {
    await sleep(500)
    f2Fields = bitableHits.map(h => h?.fields?.fields).find(f => String(f?.content ?? '').includes('带联系方式的反馈')) ?? null
  }
  ok('AC-F2a 填称呼+邮箱 → 假服务收到 5 字段（含中文键称呼/邮箱）',
    !!f2Fields && Object.keys(f2Fields).sort().join(',') === 'content,created_at,version,称呼,邮箱'
    && f2Fields['称呼'] === '小明' && f2Fields['邮箱'] === 'wavec@example.com',
    `fields=${JSON.stringify(f2Fields)}`)
  await shot(win, 'f2-submitted')

  await openFeedback()
  await win.locator('textarea[aria-labelledby="nova-feedback-title"]').fill('坏邮箱回归。')
  await win.locator('[aria-label="联系邮箱（选填）"]').fill('no-at-mark')
  await win.getByRole('button', { name: '提交', exact: true }).click()
  const errToast = await win.getByText('提交失败，请稍后重试').first().waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false)
  const toastText = await win.locator('[role="status"]').allTextContents().catch(() => [])
  await sleep(2500)
  const outbox2 = fs.existsSync(OUTBOX) ? fs.readFileSync(OUTBOX, 'utf8').trim() : ''
  const badEnqueued = bitableHits.some(h => String(h?.fields?.fields?.content ?? '').includes('坏邮箱'))
  console.log(`[f2] toast=${JSON.stringify(toastText)} bitableHits=${bitableHits.length} contents=${bitableHits.map(h => String(h?.fields?.fields?.content ?? '').slice(0, 12))}`)
  ok('AC-F2b 邮箱无 @ → 错误 toast', errToast, `status区=${JSON.stringify(toastText)}`)
  ok('AC-F2c 坏邮箱不入队（outbox 无新行，假服务无该内容记录）', outbox2 === '' && !badEnqueued, `outbox=${outbox2.slice(0, 120)} hits=${bitableHits.length} badEnqueued=${badEnqueued}`)
  await shot(win, 'f2-invalid')
  })
} catch (e) {
  console.log(`FATAL | ${e.stack ?? e.message ?? e}`)
  try { await shot(win, 'fatal') } catch {}
  results.push({ n: 'FATAL-异常中断', ok: false, e: String(e).slice(0, 300) })
} finally {
  if (app) await closeApp(app)
  srv.close()
  console.log('[phase1] app closed, fake server closed')
}

const pass = results.filter(r => r.ok).length
fs.writeFileSync(path.join(here, 'report-phase1.json'), JSON.stringify(results, null, 2))
console.log(`\n==== Phase1 ${pass}/${results.length} PASS ====`)
process.exit(0)
