// Wave B UIUX 独立检查驱动（UiuxWaveB 2026-12-14）：Electron(devUrl :1420, CDP :9222)
// + 真实 nova-core sidecar（NOVA_HOME=本目录 home，隔离）。产出截图 + observations.json。
// 运行前提：uiux-vite(:1420) 与 uiux-electron(CDP :9222) 两个服务已在跑。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const requireFromApp = createRequire(path.join(here, '..', '..', 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const HOME = path.join(here, 'uiux-home')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const obs = []
const note = (k, v) => { obs.push({ k, v }); console.log(`OBS | ${k} | ${JSON.stringify(v)}`) }
const shot = async (page, name) => { try { await page.screenshot({ path: path.join(here, `${name}.png`) }); console.log(`SHOT ${name}`) } catch (e) { console.log(`shot ${name} FAIL ${e.message}`) } }

const browser = await chromium.connectOverCDP('http://127.0.0.1:9223')
const ctx = browser.contexts()[0]
let page = ctx.pages().find(p => p.url().includes(':1420'))
if (!page) { page = await ctx.newPage(); await page.goto('http://localhost:1420') }
console.log(`page url: ${page.url()}`)
await page.waitForLoadState('domcontentloaded')
await sleep(1500)

// ---------- 阶段 0：首启三选一 → 载入示例库 ----------
try {
  // 首启遥测同意卡是全屏拦截层：先点「继续」再找 EmptyState
  const consent = page.getByRole('button', { name: '继续', exact: true })
  if (await consent.count()) { await consent.click(); await sleep(600); note('consent', '已点继续') }
  const empty = page.getByText('打开一个知识库', { exact: true })
  if (await empty.count()) {
    note('boot', 'first-run EmptyState 出现')
    await shot(page, '0-boot-empty')
    await page.getByText('没有笔记？载入示例库先逛逛').click()
    await sleep(4000)
    note('boot', '示例库载入完成')
    await shot(page, '1-vault-loaded')
  } else {
    note('boot', 'EmptyState 未出现（可能已开库）')
    await shot(page, '1-vault-loaded')
  }
} catch (e) { note('boot-error', e.message.slice(0, 200)) }

const dialog = page.locator('[role="dialog"][aria-modal="true"]').first()

async function openSettings() {
  await page.keyboard.press('Control+,')
  await sleep(700)
}
async function gotoAiTab(name) {
  await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name }).click()
  await sleep(400)
}
async function scrollContent(page, to) {
  // 设置内容列滚动（右列 overflow-y-auto）：滚轮直接打在内容上
  const box = await dialog.boundingBox()
  if (!box) return
  await page.mouse.move(box.x + box.width * 0.66, box.y + box.height * 0.5)
  await page.mouse.wheel(0, to)
  await sleep(400)
}

// ---------- 阶段 1：AiSection 对话模型 ----------
try {
  await openSettings()
  await shot(page, '2-settings-open')
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await sleep(500)
  await shot(page, '3-ai-empty')

  // ＋连接（新连接自动展开凭据表单）
  await page.getByRole('button', { name: '＋ 连接' }).click()
  await sleep(500)
  await shot(page, '4-conn-added')
  await page.getByLabel('名称').fill('测试连接UIUX')
  await page.getByLabel('地址').fill('http://127.0.0.1:9/v1')
  await sleep(200)
  await shot(page, '5-conn-filled')

  // 收起态（连接头只显名字+地址）
  await page.getByRole('button', { name: /测试连接UIUX/ }).first().click()
  await sleep(400)
  await shot(page, '6-conn-collapsed')
  await page.getByRole('button', { name: /测试连接UIUX/ }).first().click()
  await sleep(400)

  // ＋模型：行内展开表单
  await page.getByRole('button', { name: '＋ 模型' }).click()
  await sleep(400)
  await page.getByLabel('模型名').fill('gpt-uiux-test')
  await sleep(200)
  await shot(page, '7-entry-open')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await sleep(300)
  await shot(page, '8-entry-collapsed')

  // 第二个条目 + 设默认切换
  await page.getByRole('button', { name: '＋ 模型' }).click()
  await sleep(400)
  await page.getByLabel('模型名').fill('second-model')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await sleep(300)
  const setDefault = page.getByRole('button', { name: '设默认' })
  while (await setDefault.count()) {
    await setDefault.first().click()
    await sleep(300)
    if (!(await setDefault.count())) break
  }
  await shot(page, '9-two-entries')

  // 测试连接（假地址 → 错误反馈）
  await page.getByRole('button', { name: '测试连接' }).click()
  await sleep(2500)
  const status = page.locator('[role="status"]').filter({ hasText: /.*/ })
  const statusTexts = await status.allTextContents()
  note('test-conn-feedback', statusTexts)
  await shot(page, '10-test-fail')
} catch (e) { note('ai-chat-error', e.message.slice(0, 300)); await shot(page, '10z-ai-error') }

// ---------- 阶段 2：AiSection 向量模型 ----------
try {
  await scrollContent(page, 600)
  const hasAddEmbed = await page.getByRole('button', { name: '＋ 向量模型' }).count()
  note('add-embed-visible', hasAddEmbed > 0)
  if (hasAddEmbed) {
    await page.getByRole('button', { name: '＋ 向量模型' }).click()
    await sleep(400)
    await page.getByLabel('向量模型名').fill('bge-uiux')
    await shot(page, '11-embed-open')
    await page.getByRole('button', { name: '收起', exact: true }).click()
    await sleep(300)
    // 设默认 → 默认徽标移动 + 取消默认
    await page.getByRole('button', { name: '设默认' }).last().click()
    await sleep(300)
    await shot(page, '12-embed-default')
    note('embed-conn-label', await page.getByText(/@ /).allTextContents())
    const cancel = page.getByRole('button', { name: '取消默认' })
    if (await cancel.count()) { await cancel.click(); await sleep(300); note('embed-cancel-default', 'ok') }
  }
  await shot(page, '13-embed-builtin')
} catch (e) { note('ai-embed-error', e.message.slice(0, 300)); await shot(page, '13z-embed-error') }

// ---------- 阶段 3：SkillsSection 列表与副本编辑 ----------
try {
  await scrollContent(page, 0)
  await gotoAiTab('技能')
  await sleep(800)
  await shot(page, '14-skills-list')
  const rows = await page.locator('span.text-body-lg').allTextContents()
  note('skill-rows', rows)

  // 编辑内置「摘要提炼」→ 副本 + 编辑器直开
  await page.getByText('摘要提炼', { exact: true }).first().click()
  await sleep(300)
  const editBtn = page.getByRole('button', { name: '编辑', exact: true }).first()
  await editBtn.click()
  await sleep(1200)
  const editor = page.locator('[aria-label^="编辑技能"]')
  note('editor-open', await editor.count())
  await shot(page, '15-editor-open')
  const copyDir = path.join(HOME, 'sample-library', '.nova', 'skills', 'knowledge-summary')
  note('copy-on-disk', fs.existsSync(copyDir))

  // 页签切换
  const tabMain = editor.getByRole('tab', { name: 'prompts/main.md' })
  if (await tabMain.count()) {
    await tabMain.click()
    await sleep(600)
    await shot(page, '16-editor-tab-main')
    await editor.getByRole('tab', { name: 'SKILL.md' }).click()
    await sleep(400)
  }

  // dirty → 关闭拦截 → 保存
  const ta = editor.getByLabel('编辑 SKILL.md')
  const original = await ta.inputValue()
  note('skill-md-original-len', original.length)
  await ta.fill(original + '\n\n<!-- uiux 检查追加行 -->')
  await sleep(300)
  await shot(page, '17-editor-dirty')
  await editor.getByRole('button', { name: '关闭', exact: true }).click()
  await sleep(300)
  await shot(page, '18-close-hint')
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  await shot(page, '19-editor-saved')
  note('saved-status', await editor.getByText(/已保存|未保存/).allTextContents())

  // 校验失败 toast：清掉 frontmatter 再保存
  await ta.fill('完全没有 frontmatter 的内容')
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  const toast = page.locator('div[role="status"]').last()
  note('invalid-save-toast', await toast.allTextContents())
  await shot(page, '20-save-invalid')

  // 恢复原内容并保存
  await ta.fill(original)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  await editor.getByRole('button', { name: '关闭', exact: true }).click()
  await sleep(400)
} catch (e) { note('skills-editor-error', e.message.slice(0, 300)); await shot(page, '20z-skills-error') }

// ---------- 阶段 4：有新版徽标 + 弃用副本跟新版 ----------
try {
  // 关设置重开（重新挂载 → refresh 触发 newer 查询）
  await page.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(500)
  const mPath = path.join(HOME, 'sample-library', '.nova', 'skills', 'knowledge-summary', 'manifest.json')
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'))
  m.version = '0.9.0'
  fs.writeFileSync(mPath, JSON.stringify(m, null, 2))
  note('copy-version-downgraded', m.version)
  await openSettings()
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await gotoAiTab('技能')
  await sleep(1000)
  const badge = await page.getByText('有新版', { exact: true }).count()
  note('newer-badge', badge)
  await shot(page, '21-newer-badge')
  if (badge) {
    await page.getByRole('button', { name: '弃用副本跟新版' }).click()
    await sleep(300)
    await shot(page, '22-discard-confirm')
    await page.getByRole('button', { name: '再点一次确认弃用' }).click()
    await sleep(800)
    note('copy-after-discard', fs.existsSync(path.join(HOME, 'sample-library', '.nova', 'skills', 'knowledge-summary')))
    await shot(page, '23-discarded')
  }
} catch (e) { note('badge-error', e.message.slice(0, 300)); await shot(page, '23z-badge-error') }

// ---------- 阶段 5：新建技能直达 ----------
try {
  await page.getByRole('button', { name: '新建技能' }).click()
  await sleep(400)
  await shot(page, '24-new-skill-form')
  await page.getByLabel('新技能名称').fill('UIUX测试技能')
  await page.getByRole('button', { name: '创建并编辑' }).click()
  await sleep(1200)
  const editor = page.locator('[aria-label^="编辑技能"]')
  note('new-skill-editor-open', await editor.count())
  note('new-skill-editor-title', await editor.locator('h3').first().textContent())
  await shot(page, '25-new-skill-editor')
  await editor.getByRole('button', { name: '关闭', exact: true }).click()
  await sleep(400)
  await shot(page, '26-new-skill-row')
} catch (e) { note('new-skill-error', e.message.slice(0, 300)); await shot(page, '26z-new-skill-error') }

// ---------- 收尾：关设置，留现场截图 ----------
try {
  await page.getByRole('button', { name: '关闭', exact: true }).first().click()
  await sleep(400)
  await shot(page, '27-after-cleanup')
} catch { /* fine */ }

fs.writeFileSync(path.join(here, 'observations.json'), JSON.stringify(obs, null, 2))
console.log('DONE')
process.exit(0)
