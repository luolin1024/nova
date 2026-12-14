// Wave B UIUX 检查 - 收尾跑：测试连接反馈、有新版徽标（knowledge-link 副本）、新建技能、清理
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
await sleep(800)
const dialog = page.locator('[role="dialog"][aria-modal="true"]').first()
const editor = () => page.locator('[aria-label^="编辑技能"]')

// ---------- 复位：探针留下的编辑器（clean）+ 设置 ----------
try {
  if (await editor().count()) {
    await editor().getByRole('button', { name: '关闭' }).last().click()
    await sleep(500)
  }
  await dialog.getByRole('button', { name: '关闭' }).click().catch(() => {})
  await sleep(500)
} catch (e) { note('reset-error', e.message.slice(0, 120)) }

// ---------- A：测试连接错误反馈（模型对接页，连接已存在草稿态丢失则重建） ----------
try {
  await page.keyboard.press('Control+,')
  await sleep(800)
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await sleep(300)
  await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name: '模型对接' }).click()
  await sleep(500)
  await shot(page, 'r3-ai-models-tab')
  // 草稿随 dialog 关闭重置：若无连接则重建一条
  if (!(await page.getByRole('button', { name: '＋ 模型' }).count())) {
    await page.getByRole('button', { name: '＋ 连接' }).click()
    await sleep(400)
    await page.getByLabel('名称', { exact: true }).fill('测试连接UIUX')
    await page.getByLabel('地址', { exact: true }).fill('http://127.0.0.1:9/v1')
    await sleep(200)
  } else {
    // 草稿在（dialog 未销毁）：补名称/地址
    const nameInput = page.getByLabel('名称', { exact: true })
    if (await nameInput.count()) {
      await nameInput.fill('测试连接UIUX')
      await page.getByLabel('地址', { exact: true }).fill('http://127.0.0.1:9/v1')
    }
  }
  await page.getByRole('button', { name: '测试连接', exact: true }).click()
  await sleep(2500)
  note('test-conn-feedback', await page.locator('[role="status"]').allTextContents())
  await shot(page, 'r3-test-fail')
} catch (e) { note('test-conn-error', e.message.slice(0, 200)); await shot(page, 'r3z-test-error') }

// ---------- B：有新版徽标 + 弃用副本（knowledge-link 副本已存在于 vault） ----------
const mPath = path.join(HOME, 'sample-library', '.nova', 'skills', 'knowledge-link', 'manifest.json')
try {
  await dialog.getByRole('button', { name: '关闭' }).click().catch(() => {})
  await sleep(500)
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'))
  m.version = '0.9.0'
  fs.writeFileSync(mPath, JSON.stringify(m, null, 2))
  note('copy-version-downgraded', m.version)
  await page.keyboard.press('Control+,')
  await sleep(800)
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name: '技能' }).click()
  await sleep(1000)
  note('newer-badge', await page.getByText('有新版', { exact: true }).count())
  await shot(page, 'r3-newer-badge')
  await page.getByRole('button', { name: '弃用副本跟新版' }).click()
  await sleep(300)
  await shot(page, 'r3-discard-confirm')
  await page.getByRole('button', { name: '再点一次确认弃用' }).click()
  await sleep(900)
  note('copy-after-discard', fs.existsSync(path.dirname(mPath)))
  await shot(page, 'r3-discarded')
} catch (e) { note('badge-error', e.message.slice(0, 200)); await shot(page, 'r3z-badge-error') }

// ---------- C：新建技能直达 ----------
try {
  await page.getByRole('button', { name: '新建技能' }).click()
  await sleep(400)
  await shot(page, 'r3-new-skill-form')
  await page.getByLabel('新技能名称').fill('UIUX测试技能')
  await page.getByRole('button', { name: '创建并编辑' }).click()
  await sleep(1500)
  note('new-skill-editor-open', await editor().count())
  note('new-skill-editor-title', await editor().locator('h3').first().textContent().catch(() => ''))
  await shot(page, 'r3-new-skill-editor')
  await editor().getByRole('button', { name: '关闭' }).last().click()
  await sleep(500)
  await shot(page, 'r3-new-skill-row')
} catch (e) { note('new-skill-error', e.message.slice(0, 200)); await shot(page, 'r3z-new-skill-error') }

// ---------- 收尾：关设置 + 清掉新建技能目录 ----------
try {
  await dialog.getByRole('button', { name: '关闭' }).click().catch(() => {})
  await sleep(400)
  await shot(page, 'r3-final')
  const skillsRoot = path.join(HOME, 'sample-library', '.nova', 'skills')
  if (fs.existsSync(skillsRoot)) {
    for (const d of fs.readdirSync(skillsRoot)) fs.rmSync(path.join(skillsRoot, d), { recursive: true, force: true })
  }
  note('cleanup-skills', fs.existsSync(skillsRoot) ? fs.readdirSync(skillsRoot) : 'dir-gone')
} catch (e) { note('cleanup-error', e.message.slice(0, 120)) }

fs.writeFileSync(path.join(here, 'observations-r3.json'), JSON.stringify(obs, null, 2))
console.log('DONE')
process.exit(0)
