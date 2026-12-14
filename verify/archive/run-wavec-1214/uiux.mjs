// Wave C UIUX 独立检查驱动（UiuxWaveC 2026-12-14）：工作流编辑器/运行三态/日志 + 关于·数据与隐私 + 反馈弹窗
// 与 FuncTestWaveC 同目录但完全隔离：uiux-home / uiux-vault / electron-userdata-uix / uix-*.png
// 运行前提：uiux-vite-c(:1420) 已起。node verify/run-wavec-1214/uiux.mjs
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'uiux-home')
const VAULT = path.join(here, 'uiux-vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const obs = []
const ok = (n, c, e = '') => { obs.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'NOTE'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `uix-${name}.png`), timeout: 10000 }); console.log(`SHOT uix-${name}`) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// ---------- 隔离 home（克隆 waveb：模型连接齐备）+ 库 ----------
fs.rmSync(HOME, { recursive: true, force: true })
fs.cpSync(path.join(repo, 'verify', 'archive', 'run-waveb-1214', 'home'), HOME, { recursive: true })
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
settings.recent_vaults = [VAULT]
settings.last_vault = VAULT
delete settings.last_doc
delete settings.tab_layout
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2))
fs.rmSync(VAULT, { recursive: true, force: true })
fs.mkdirSync(path.join(VAULT, 'pages'), { recursive: true })
fs.writeFileSync(path.join(VAULT, 'pages/欢迎.md'), '# 欢迎\n\nUIUX 检查种子笔记。')

// ---------- 假端点 :18131：slow 慢 2.2s（捕运行中态），其余即回 ----------
const srv = http.createServer((req, res) => {
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body><h1>测试页</h1><p>正文内容用于脚本抓取检查。</p></body></html>')
  }, req.url?.includes('slow') ? 2200 : 50)
})
await new Promise(r => srv.listen(18131, '127.0.0.1', r))

// ---------- Electron 壳（userData 隔离防单实例锁） ----------
const ELECTRON_USERDATA = path.join(here, 'electron-userdata-uix')
try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }) } catch {}
const app = await _electron.launch({
  args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
const win = await app.firstWindow()
win.on('pageerror', e => console.log(`[pageerror] ${e}`))
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(800)

const listRow = (name) => win.locator('[aria-label="工作流列表"] li').filter({ hasText: name })
const runRow = (name) => win.locator('[aria-label="执行历史"] li').filter({ hasText: name })
const saveWorkflow = async (name) => {
  await win.getByLabel('工作流名称').fill(name)
  await win.getByRole('button', { name: '保存工作流' }).click()
  await sleep(600)
}
const addChip = async (host) => {
  await win.getByLabel('添加白名单域名').fill(host)
  await win.getByLabel('添加白名单域名').press('Enter')
  await sleep(150)
}
const runAndWait = async (name, states, timeoutMs = 30000) => {
  await listRow(name).getByRole('button', { name: '运行', exact: true }).click()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const txt = await runRow(name).first().innerText().catch(() => '')
    if (states.some(s => txt.includes(s))) return txt
    await sleep(400)
  }
  return ''
}

try {
  // ---------- A. 工作流视图：空态 + 新建表单三类节点 ----------
  await win.locator('nav[aria-label="工作模式"] button[aria-label="工作流"]').click()
  await win.locator('[aria-label="自动化视图"]').waitFor({ state: 'visible', timeout: 15000 })
  await sleep(500)
  await shot(win, 'wf-list-empty')
  ok('wf-empty-state', await win.getByText('还没有工作流').isVisible().catch(() => false))

  await win.getByRole('button', { name: '新建工作流' }).click()
  await win.locator('[aria-label="新建工作流"]').waitFor({ timeout: 5000 })
  await shot(win, 'wf-form-new')

  // 技能步骤表单
  await win.getByLabel('节点类型-1').selectOption('skill_step')
  await sleep(300)
  await shot(win, 'wf-form-skill')
  // MCP 工具表单
  await win.getByLabel('节点类型-1').selectOption('mcp_tool')
  await sleep(300)
  await shot(win, 'wf-form-mcp')
  // 脚本表单：代码 textarea + 白名单
  await win.getByLabel('节点类型-1').selectOption('script')
  await sleep(300)
  await shot(win, 'wf-form-script')
  await win.getByLabel('脚本代码-1').fill(`const r = await fetch('http://127.0.0.1:18131/slow')
const text = await r.text()
return { len: text.length }`)
  await addChip('127.0.0.1')
  await addChip('example.com')
  // 重复添加不加成
  await addChip('127.0.0.1')
  const chipCount = await win.locator('[aria-label="域名白名单"] button[aria-label^="移除白名单域名"]').count()
  ok('wf-chips-dedup', chipCount === 2, `chips=${chipCount}`)
  await shot(win, 'wf-form-chips')
  await saveWorkflow('慢速抓取演示')
  const rowTxt = await listRow('慢速抓取演示').innerText().catch(() => '')
  ok('wf-row-chain', /手动触发/.test(rowTxt) && /脚本/.test(rowTxt), rowTxt.replaceAll('\n', ' ').slice(0, 120))
  await shot(win, 'wf-list-one')

  // 运行中态（慢端点窗口）
  await listRow('慢速抓取演示').getByRole('button', { name: '运行', exact: true }).click()
  await sleep(500)
  const runningTxt = await runRow('慢速抓取演示').first().innerText().catch(() => '')
  ok('wf-run-running-chip', runningTxt.includes('运行中') || runningTxt.includes('已创建'), runningTxt.replaceAll('\n', ' ').slice(0, 100))
  await shot(win, 'wf-run-running')
  const doneTxt = await runAndWait('慢速抓取演示', ['已完成', '失败'])
  ok('wf-run-completed', doneTxt.includes('已完成'), doneTxt.replaceAll('\n', ' ').slice(0, 100))
  await shot(win, 'wf-run-completed')
  // 日志回显
  await runRow('慢速抓取演示').first().getByRole('button').first().click()
  await win.locator('[aria-label="节点日志"]').waitFor({ timeout: 5000 })
  await sleep(300)
  const logsTxt = await win.locator('[aria-label="节点日志"]').innerText()
  ok('wf-logs-content', /手动触发/.test(logsTxt) && /脚本/.test(logsTxt) && /(ms|成功)/.test(logsTxt), logsTxt.replaceAll('\n', ' ').slice(0, 200))
  await shot(win, 'wf-run-logs')

  // 失败态：白名单拦截
  await win.getByRole('button', { name: '新建工作流' }).click()
  await win.getByLabel('节点类型-1').selectOption('script')
  await win.getByLabel('脚本代码-1').fill(`const r = await fetch('http://127.0.0.1:18131/page')
return { len: (await r.text()).length }`)
  await addChip('example.com')
  await saveWorkflow('白名单拦截演示')
  const failTxt = await runAndWait('白名单拦截演示', ['失败', '已完成'])
  ok('wf-run-failed', failTxt.includes('失败'), failTxt.replaceAll('\n', ' ').slice(0, 160))
  await shot(win, 'wf-run-failed')
  await runRow('白名单拦截演示').first().getByRole('button').first().click()
  await win.locator('[aria-label="节点日志"]').waitFor({ timeout: 5000 })
  await sleep(300)
  await shot(win, 'wf-run-failed-logs')

  // 编辑态复用表单
  await listRow('慢速抓取演示').getByRole('button', { name: '编辑', exact: true }).click()
  await win.locator('[aria-label="编辑工作流"]').waitFor({ timeout: 5000 })
  await sleep(300)
  await shot(win, 'wf-edit-form')
  await win.locator('[aria-label="编辑工作流"]').getByRole('button', { name: '取消' }).click()

  // 删除两段确认
  await listRow('白名单拦截演示').getByRole('button', { name: '删除', exact: true }).click()
  await sleep(200)
  await shot(win, 'wf-del-confirm')
  const confirmTxt = await listRow('白名单拦截演示').innerText()
  ok('wf-del-two-step', confirmTxt.includes('再点一次确认删除'))
  await listRow('白名单拦截演示').getByRole('button', { name: '再点一次确认删除' }).click()
  await sleep(500)

  // ---------- B. 设置 → 关于（数据与隐私） ----------
  await win.keyboard.press('Control+,')
  await win.locator('nav[aria-label="设置分组"]').waitFor({ timeout: 5000 })
  await win.locator('nav[aria-label="设置分组"]').getByRole('button', { name: '关于' }).click()
  await sleep(500)
  await shot(win, 'about-top')
  const privacy = win.getByText('数据与隐私', { exact: true })
  await privacy.scrollIntoViewIfNeeded()
  await sleep(300)
  await shot(win, 'about-privacy')
  // 崩溃报告开关门控语义（需先开匿名统计）
  const rowId = async (label) => win.evaluate(`(() => {
    const els = [...document.querySelectorAll('[aria-modal="true"] *')].filter(e => e.textContent?.trim() === ${JSON.stringify(label)} && e.children.length === 0)
    return els[0]?.id ?? null
  })()`)
  const tlmId = await rowId('匿名使用统计')
  const crashId = await rowId('崩溃报告')
  ok('about-ids', !!tlmId && !!crashId, `tlm=${tlmId} crash=${crashId}`)
  const crashGroup = (id) => win.locator(`[aria-labelledby="${id}"]`)
  // 关掉匿名统计 → 崩溃报告开启项禁用
  if (tlmId) {
    await win.locator(`[aria-labelledby="${tlmId}"]`).getByRole('button', { name: '关闭' }).click()
    await sleep(400)
  }
  const disabled = crashId ? await crashGroup(crashId).getByRole('button', { name: '开启' }).isDisabled().catch(() => null) : null
  ok('about-crash-gated', disabled === true, `crash-open disabled=${disabled}`)
  await shot(win, 'about-crash-gated')
  if (tlmId) { await win.locator(`[aria-labelledby="${tlmId}"]`).getByRole('button', { name: '开启' }).click(); await sleep(300) }

  // ---------- C. 反馈弹窗 ----------
  await win.keyboard.press('Escape')
  await sleep(500)
  await win.locator('[role="group"][aria-label="窗口控制"]').getByRole('button', { name: '反馈' }).click()
  await win.locator('#nova-feedback-title').waitFor({ timeout: 5000 })
  await sleep(300)
  await shot(win, 'feedback')
  const submitBtn = win.getByRole('button', { name: '提交', exact: true })
  ok('feedback-empty-disabled', await submitBtn.isDisabled())
  await win.getByLabel('怎么称呼（选填）').fill('检查员')
  await win.getByLabel('联系邮箱（选填）').fill('qa@example.com')
  await sleep(200)
  await shot(win, 'feedback-filled')
  await win.keyboard.press('Escape')
  await sleep(400)
  ok('feedback-esc-close', !(await win.locator('#nova-feedback-title').isVisible().catch(() => false)))
} catch (e) {
  console.log(`[fatal] ${e.message}`)
  await shot(win, 'fatal-uix')
} finally {
  await app.close().catch(() => {})
  srv.close()
  fs.writeFileSync(path.join(here, 'observations-uix.json'), JSON.stringify(obs, null, 2))
  console.log('DONE')
  process.exit(0)
}
