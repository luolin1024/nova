// Wave C2 UIUX 独立检查驱动（UiuxAgent 2026-12-14）：设置 Agents 区块 / 会话头部运行时切换 / 系统 agent 回显
// 隔离：home / vault / userdata 全在 verify/run-c2-ui-1214/ 内；前提：uiux-vite-c2(:1420) 已起。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home')
const VAULT = path.join(here, 'vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const obs = []
const ok = (n, c, e = '') => { obs.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'NOTE'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `c2-${name}.png`), timeout: 10000 }); console.log(`SHOT c2-${name}`) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// ---------- 隔离 home（克隆 waveb：模型连接齐备）+ 新库 ----------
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
fs.rmSync(path.join(here, 'vault'), { recursive: true, force: true })
fs.mkdirSync(path.join(here, 'vault', 'pages'), { recursive: true })
fs.writeFileSync(path.join(here, 'vault', 'pages', '欢迎.md'), '# 欢迎\n\nC2 UIUX 检查种子笔记。')

// ---------- Electron 壳（userData 隔离防单实例锁） ----------
const ELECTRON_USERDATA = path.join(here, 'userdata')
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

const badge = () => win.locator('span[title^="当前生效的运行时"]')
const rtSelect = () => win.getByLabel('会话运行时')
const composer = () => win.locator('textarea[placeholder^="提问"]')

const CHAT = !process.env.SETTINGS_ONLY

try {
  if (CHAT) {
  // ---------- 1. AI 标签：头部默认内置 pi ----------
  await win.getByRole('button', { name: 'AI助手' }).click()
  await sleep(700)
  await win.getByRole('button', { name: '＋ 新对话' }).click().catch(() => {})
  await sleep(400)
  await badge().waitFor({ state: 'visible', timeout: 15000 })
  const badge0 = (await badge().textContent()) ?? ''
  ok('头部徽标默认「内置 pi」', badge0.includes('内置 pi'), badge0)
  await shot(win, 'header-pi')

  // ---------- 2. 切到 Claude Code：徽标即时更新 ----------
  await rtSelect().selectOption({ label: 'Claude Code' })
  await sleep(500)
  const badge1 = (await badge().textContent()) ?? ''
  ok('切换后徽标「本机 Claude Code」', /本机 Claude Code/.test(badge1), badge1)
  await shot(win, 'header-claude')

  // ---------- 3. 造一次回显：claude 只读任务（出步骤） ----------
  await composer().fill('用只读方式看看当前目录第一层有哪些文件和文件夹，然后用一句话告诉我这个目录像什么。')
  await win.getByRole('button', { name: '发送', exact: true }).click()
  await win.locator('span[aria-label="运行中"]').waitFor({ state: 'visible', timeout: 20000 })
  ok('流式中「运行中」徽标出现', true)
  const stopBtn = () => win.getByRole('button', { name: '停止', exact: true })
  ok('composer 停止钮出现', await stopBtn().isVisible().catch(() => false))
  await shot(win, 'echo-running')
  await win.locator('span[aria-label="运行中"]').waitFor({ state: 'detached', timeout: 240000 })
  await sleep(600)
  const toggle = win.getByRole('button', { name: '展开推理' })
  const hasToggle = await toggle.isVisible().catch(() => false)
  ok('「推理细节（N 步）」折叠钮出现', hasToggle)
  await shot(win, 'echo-done')
  if (hasToggle) {
    await toggle.click()
    await sleep(350)
    const collapse = win.getByRole('button', { name: '收起推理' })
    ok('展开后变「收起推理」', await collapse.isVisible().catch(() => false))
    await shot(win, 'echo-steps')
    await collapse.click()
    await sleep(250)
  }

  // ---------- 4. 停止态：长任务点停止 ----------
  await composer().fill('写一篇约500字的散文《湖》，只输出正文，不要使用任何工具。')
  await win.getByRole('button', { name: '发送', exact: true }).click()
  await win.locator('span[aria-label="运行中"]').waitFor({ state: 'visible', timeout: 20000 })
  await sleep(6000)
  await stopBtn().click()
  const stopped = win.getByText('Agent 任务已停止').first()
  await stopped.waitFor({ state: 'visible', timeout: 20000 })
  ok('停止后出现「Agent 任务已停止」反馈', true)
  await shot(win, 'echo-killed')

  // ---------- 5. 切回内置 Pi：历史不扰动 ----------
  await rtSelect().selectOption({ label: '内置 Pi' })
  await sleep(400)
  const badge2 = (await badge().textContent()) ?? ''
  ok('切回内置 pi 徽标更新', badge2.includes('内置 pi'), badge2)
  const historyKept = await win.getByText('只读方式看看当前目录').first().isVisible().catch(() => false)
  ok('切换运行时历史未扰动', historyKept)
  await shot(win, 'header-back-pi')
  }

  // ---------- 6. 设置 → Agents 区块 ----------
  await win.getByRole('button', { name: '设置（Ctrl+,）' }).click()
  await sleep(600)
  await win.locator('nav[aria-label="设置分组"]').getByRole('button', { name: 'Agents', exact: true }).click()
  await sleep(600)
  // 页签默认「模型对接」：先截页签顶部（模型配置在上方），再滚到 Agents 小节
  await shot(win, 'settings-models-top')
  const agentsHeading = win.getByRole('heading', { name: 'Agents', exact: true })
  await agentsHeading.waitFor({ state: 'visible', timeout: 10000 })
  await agentsHeading.scrollIntoViewIfNeeded()
  await sleep(300)
  const list = win.locator('ul[aria-labelledby$="-agents-list"]')
  const listVisible = await list.isVisible().catch(() => false)
  ok('扫描列表渲染（claude 在列）', listVisible)
  const rowText = listVisible ? (await list.locator('li').first().textContent()) ?? '' : ''
  ok('行内容含 名称/版本/可用态', /Claude Code/.test(rowText) && /2\.1\.332/.test(rowText) && /可用/.test(rowText), rowText.slice(0, 80))
  const claudeCheck = list.getByRole('checkbox', { name: 'Claude Code' })
  const checkCount = await list.getByRole('checkbox').count()
  let allChecked = checkCount > 0
  for (let i = 0; i < checkCount; i++) if (!(await list.getByRole('checkbox').nth(i).isChecked().catch(() => false))) allChecked = false
  ok(`行首启停 checkbox 齐备且首扫全启用（${checkCount} 行）`, allChecked)
  await shot(win, 'agents-section')

  // 重新扫描 → 状态行
  await win.getByRole('button', { name: '重新扫描', exact: true }).click()
  await win.locator('p[role="status"]').waitFor({ state: 'visible', timeout: 30000 })
  const msg = (await win.locator('p[role="status"]').textContent()) ?? ''
  ok('重扫后状态反馈', /扫描完成/.test(msg), msg)
  await shot(win, 'agents-rescan')

  // 默认运行时下拉
  const defSel = win.getByLabel('默认运行时')
  const defOpts = await defSel.locator('option').allTextContents()
  ok('默认运行时下拉含 内置 Pi + Claude Code', defOpts.some(t => t.includes('内置 Pi')) && defOpts.some(t => t.includes('Claude Code')), defOpts.join('|'))

  // 启停：先把默认设为 Claude Code，再停用它 → 默认回落内置 Pi；再启用 → 选项恢复
  await defSel.selectOption({ label: 'Claude Code' })
  await sleep(500)
  ok('默认运行时可设为 Claude Code', (await defSel.evaluate(el => el.value)) === 'claude')
  await claudeCheck.uncheck()
  await sleep(800)
  const defValOff = await defSel.evaluate(el => el.value)
  ok('停用当前默认 → 默认回落内置 Pi', defValOff === '', `value="${defValOff}"`)
  await shot(win, 'agents-toggle-off')
  await claudeCheck.check()
  await sleep(800)
  ok('重新启用恢复勾选', await claudeCheck.isChecked())
  const defOptsBack = await defSel.locator('option').allTextContents()
  ok('重新启用后默认下拉恢复 Claude Code 选项', defOptsBack.some(t => t.includes('Claude Code')), defOptsBack.join('|'))
  await shot(win, 'agents-toggle-back')
} catch (e) {
  console.log(`FATAL | ${e.message}`)
  try { await shot(win, 'fatal') } catch {}
} finally {
  await app.close().catch(() => {})
  console.log(`SUMMARY ${obs.filter(o => o.ok).length}/${obs.length} PASS`)
}
