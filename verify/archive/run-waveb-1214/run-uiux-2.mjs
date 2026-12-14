// Wave B UIUX 检查 - 续跑（run1 选择器歧义修复）：exact labels、footer 关闭、toast 定位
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
const page = ctx.pages().find(p => p.url().includes(':1420'))
await sleep(1000)
const dialog = page.locator('[role="dialog"][aria-modal="true"]').first()
const editor = () => page.locator('[aria-label^="编辑技能"]')

// ---------- 复位：关编辑器（dirty 两次关）+ 关设置 ----------
try {
  if (await editor().count()) {
    const closeBtn = editor().getByRole('button', { name: '关闭' }).last()
    await closeBtn.click(); await sleep(400)
    await closeBtn.click().catch(() => {}); await sleep(500)
    note('reset', 'editor closed')
  }
  await dialog.getByRole('button', { name: '关闭' }).click().catch(() => {})
  await sleep(600)
} catch (e) { note('reset-error', e.message.slice(0, 150)) }

async function gotoAiTab(name) {
  await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name }).click()
  await sleep(400)
}

// ---------- 阶段 1（重跑）：AiSection 对话模型 ----------
try {
  await page.keyboard.press('Control+,')
  await sleep(800)
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await sleep(400)
  await shot(page, 'r2-ai-empty')
  await page.getByRole('button', { name: '＋ 连接' }).click()
  await sleep(500)
  await page.getByLabel('名称', { exact: true }).fill('测试连接UIUX')
  await page.getByLabel('地址', { exact: true }).fill('http://127.0.0.1:9/v1')
  await sleep(200)
  await shot(page, 'r2-conn-filled')
  // 收起连接头 → 只显名字+地址；再展开
  await page.getByRole('button', { name: /测试连接UIUX/ }).first().click()
  await sleep(400)
  await shot(page, 'r2-conn-collapsed')
  await page.getByRole('button', { name: /测试连接UIUX/ }).first().click()
  await sleep(400)
  // ＋模型 ×2，第二个设默认
  await page.getByRole('button', { name: '＋ 模型' }).click()
  await sleep(400)
  await page.getByLabel('模型名', { exact: true }).fill('gpt-uiux-test')
  await sleep(150)
  await shot(page, 'r2-entry-open')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await sleep(300)
  await shot(page, 'r2-entry-collapsed')
  await page.getByRole('button', { name: '＋ 模型' }).click()
  await sleep(400)
  await page.getByLabel('模型名', { exact: true }).fill('second-model')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await sleep(300)
  const setDefaults = page.getByRole('button', { name: '设默认' })
  note('set-default-count', await setDefaults.count())
  await setDefaults.first().click()
  await sleep(300)
  await shot(page, 'r2-two-entries')
  // 测试连接 → 错误反馈
  await page.getByRole('button', { name: '测试连接' }).click()
  await sleep(2500)
  note('test-conn-feedback', await page.locator('[role="status"]').allTextContents())
  await shot(page, 'r2-test-fail')
} catch (e) { note('ai-chat-error', e.message.slice(0, 250)); await shot(page, 'r2z-ai-error') }

// ---------- 阶段 2（重跑）：向量模型 ----------
try {
  const embedBox = page.locator('[aria-label="远端向量模型"]')
  await page.getByRole('button', { name: '＋ 向量模型' }).click()
  await sleep(400)
  await page.getByLabel('向量模型名').fill('bge-uiux')
  await shot(page, 'r2-embed-open')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await sleep(300)
  await embedBox.getByRole('button', { name: '设默认' }).click()
  await sleep(300)
  await shot(page, 'r2-embed-default')
  note('embed-cancel-visible', await embedBox.getByRole('button', { name: '取消默认' }).count())
  await embedBox.getByRole('button', { name: '取消默认' }).click()
  await sleep(300)
  await shot(page, 'r2-embed-builtin')
} catch (e) { note('ai-embed-error', e.message.slice(0, 250)); await shot(page, 'r2z-embed-error') }

// ---------- 阶段 3（重跑）：技能副本编辑器 ----------
const mPath = path.join(HOME, 'sample-library', '.nova', 'skills', 'knowledge-summary', 'manifest.json')
try {
  await gotoAiTab('技能')
  await sleep(800)
  await page.getByText('摘要提炼', { exact: true }).first().click()
  await sleep(200)
  await page.getByRole('button', { name: '编辑', exact: true }).first().click()
  await sleep(1500)
  note('editor-open', await editor().count())
  note('copy-on-disk', fs.existsSync(path.dirname(mPath)))
  await shot(page, 'r2-editor-open')
  const tabMain = editor().getByRole('tab', { name: 'prompts/main.md' })
  if (await tabMain.count()) {
    await tabMain.click(); await sleep(600)
    await shot(page, 'r2-editor-tab-main')
    await editor().getByRole('tab', { name: 'SKILL.md' }).click(); await sleep(400)
  }
  const ta = editor().getByLabel('编辑 SKILL.md')
  const original = await ta.inputValue()
  await ta.fill(original + '\n\n<!-- uiux 检查追加行 -->')
  await sleep(300)
  await shot(page, 'r2-editor-dirty')
  const closeBtn = editor().getByRole('button', { name: '关闭' }).last()
  await closeBtn.click(); await sleep(300)
  await shot(page, 'r2-close-hint')
  note('close-hint', await editor().getByText('未保存的修改将丢弃').count())
  await editor().getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  await shot(page, 'r2-editor-saved')
  note('saved-status', await editor().getByText(/有未保存的修改|已保存/).allTextContents())
  // 校验失败 toast
  await ta.fill('完全没有 frontmatter 的内容')
  await editor().getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  const toast = page.locator('div.fixed.bottom-10')
  note('invalid-save-toast', await toast.allTextContents())
  await shot(page, 'r2-save-invalid')
  await ta.fill(original)
  await editor().getByRole('button', { name: '保存', exact: true }).click()
  await sleep(800)
  await closeBtn.click()
  await sleep(500)
  note('editor-closed-clean', (await editor().count()) === 0)
} catch (e) { note('skills-editor-error', e.message.slice(0, 250)); await shot(page, 'r2z-skills-error') }

// ---------- 阶段 4（重跑）：有新版徽标 + 弃用副本 ----------
try {
  // 关设置重开（重挂载触发 refresh）
  await dialog.getByRole('button', { name: '关闭' }).click()
  await sleep(600)
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'))
  m.version = '0.9.0'
  fs.writeFileSync(mPath, JSON.stringify(m, null, 2))
  note('copy-version-downgraded', m.version)
  await page.keyboard.press('Control+,')
  await sleep(800)
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await gotoAiTab('技能')
  await sleep(1000)
  note('newer-badge', await page.getByText('有新版', { exact: true }).count())
  await shot(page, 'r2-newer-badge')
  await page.getByRole('button', { name: '弃用副本跟新版' }).click()
  await sleep(300)
  await shot(page, 'r2-discard-confirm')
  await page.getByRole('button', { name: '再点一次确认弃用' }).click()
  await sleep(900)
  note('copy-after-discard', fs.existsSync(path.dirname(mPath)))
  await shot(page, 'r2-discarded')
} catch (e) { note('badge-error', e.message.slice(0, 250)); await shot(page, 'r2z-badge-error') }

// ---------- 阶段 5（重跑）：新建技能直达 ----------
try {
  await page.getByRole('button', { name: '新建技能' }).click()
  await sleep(400)
  await shot(page, 'r2-new-skill-form')
  await page.getByLabel('新技能名称').fill('UIUX测试技能')
  await page.getByRole('button', { name: '创建并编辑' }).click()
  await sleep(1500)
  note('new-skill-editor-open', await editor().count())
  note('new-skill-editor-title', await editor().locator('h3').first().textContent().catch(() => ''))
  await shot(page, 'r2-new-skill-editor')
  await editor().getByRole('button', { name: '关闭' }).last().click()
  await sleep(500)
  await shot(page, 'r2-new-skill-row')
} catch (e) { note('new-skill-error', e.message.slice(0, 250)); await shot(page, 'r2z-new-skill-error') }

// ---------- 收尾：关设置 + 清理新建技能目录 ----------
try {
  await dialog.getByRole('button', { name: '关闭' }).click().catch(() => {})
  await sleep(400)
  await shot(page, 'r2-after-cleanup')
  const skillsRoot = path.join(HOME, 'sample-library', '.nova', 'skills')
  if (fs.existsSync(skillsRoot)) {
    for (const d of fs.readdirSync(skillsRoot)) {
      if (d !== 'knowledge-summary') fs.rmSync(path.join(skillsRoot, d), { recursive: true, force: true })
    }
  }
  note('cleanup', fs.existsSync(skillsRoot) ? fs.readdirSync(skillsRoot) : 'no-dir')
} catch (e) { note('cleanup-error', e.message.slice(0, 150)) }

fs.writeFileSync(path.join(here, 'observations-r2.json'), JSON.stringify(obs, null, 2))
console.log('DONE')
process.exit(0)
