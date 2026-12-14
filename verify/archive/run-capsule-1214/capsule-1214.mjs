// T-103 批1 bug #5 独立功能测试二次验收（FuncTest 2026-12-14）
// AI 划线胶囊浮层输入框「点空白即收」：真实 UI 链路（dev :1420 浏览器演示回退 + Playwright chromium）
// 运行：node D:/Projects/2070/nova/verify/run-capsule-1214/capsule-1214.mjs
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const devLog = path.join(here, 'dev.log')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const APP = 'http://localhost:1420'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (page, name) => { try { await page.screenshot({ path: path.join(here, `${name}.png`) }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

const waitPort = (port, ms) => new Promise((res, rej) => {
  const t0 = Date.now()
  const tick = () => {
    const s = net.connect(port, '127.0.0.1')
    s.once('connect', () => { s.destroy(); res(true) })
    s.once('error', () => { s.destroy(); if (Date.now() - t0 > ms) rej(new Error(`port ${port} not ready in ${ms}ms`)); else setTimeout(tick, 500) })
  }
  tick()
})

// ---------- 1. 启动 dev 实例（vite :1420 + electron 壳） ----------
writeFileSync(devLog, '')
const dev = spawn('pnpm dev', {
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  shell: true,
  stdio: ['ignore', 'pipe', 'pipe'],
})
const logChunk = (c) => appendFileSync(devLog, c.toString())
dev.stdout.on('data', logChunk)
dev.stderr.on('data', logChunk)
dev.on('exit', (code) => appendFileSync(devLog, `\n[dev exited code=${code}]\n`))

let browser = null
let failed = 'no'
try {
  await waitPort(1420, 120000)
  console.log('[dev] vite :1420 ready')

  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })

  // 演示图床：库内相对路径图片用路由拦截喂真 PNG
  const PNG1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGP8z8Dwn4GBgYGJAQwAHxcCAqmLcG0AAAAASUVORK5CYII=', 'base64')
  await page.route('**/images/pic.png', r => r.fulfill({ contentType: 'image/png', body: PNG1x1 }))

  await page.goto(APP, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.ProseMirror', { timeout: 30000 })
  await sleep(600)
  // 遥测同意弹窗（opt-out 默认）：点「继续」关掉
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) await cont.click()
  // 展开并打开 pages/卡片笔记写作法
  let row = page.locator('[data-row]', { hasText: '卡片笔记写作法' }).first()
  if (!(await row.isVisible().catch(() => false))) {
    await page.locator('[data-row]', { hasText: 'pages' }).first().click()
    await sleep(900)
    row = page.locator('[data-row]', { hasText: '卡片笔记写作法' }).first()
  }
  await row.click()
  await page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).waitFor({ state: 'visible', timeout: 10000 })
  await sleep(400)
  await shot(page, '0-boot')

  const floats = () => page.locator('[data-nova-float-input]').count()
  const selectPara = async () => {
    const p = page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).first()
    await p.click({ clickCount: 3 })
    await page.locator('.milkdown-toolbar [data-toolbar-item="nova-custom"]').waitFor({ state: 'visible', timeout: 5000 })
  }
  const blankClick = async () => {
    const box = await page.locator('.crepe-wrap').boundingBox()
    await page.mouse.click(box.x + box.width * 0.6, box.y + box.height - 24)
  }

  // ===== 验收 1：选中文本 → Crepe 工具条（划线胶囊）出现 =====
  await selectPara()
  const tb = page.locator('.milkdown-toolbar')
  const tbVisible = await tb.isVisible()
  await shot(page, '1-toolbar')
  ok('1 选中文本→Crepe工具条出现', tbVisible, `toolbar=${tbVisible}`)

  // ===== 验收 2：点「对话」→ 浮层输入框出现（placeholder 正确） =====
  const openAi = async () => {
    await page.locator('[data-toolbar-item="nova-custom"]').click()
    await page.locator('[data-nova-float-input]').waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
  }
  await openAi()
  await sleep(150) // 排查「打开点击自己触发外点关闭」竞态
  const n2 = await floats()
  const ph = page.locator('[data-nova-float-input] input[placeholder="输入指令，Enter 让 AI 改写选中文字"]')
  const phOk = n2 === 1 && await ph.isVisible()
  await shot(page, '2-ai-input')
  ok('2 点对话→浮层出现+placeholder', phOk, `count=${n2}`)

  // ===== 验收 3：点正文空白 → 浮层消失 =====
  await blankClick()
  await sleep(200)
  const n3 = await floats()
  await shot(page, '3-blank-closed')
  ok('3 点空白→浮层消失', n3 === 0, `count=${n3}`)

  // ===== 验收 4：重开 → 输入文字 → 点空白 → 消失（与内容无关） =====
  await selectPara()
  await openAi()
  await page.keyboard.type('改得更简洁一点')
  const v4 = await page.locator('[data-nova-float-input] input').inputValue().catch(() => '')
  await shot(page, '4-typed')
  await blankClick()
  await sleep(200)
  const n4 = await floats()
  await shot(page, '4-blank-closed')
  ok('4 有输入内容→点空白仍消失', n4 === 0 && v4 === '改得更简洁一点', `count=${n4} value="${v4}"`)

  // ===== 验收 5a：Esc 关闭 =====
  await selectPara()
  await openAi()
  const n5open = await floats()
  await page.keyboard.press('Escape')
  await sleep(200)
  const n5a = await floats()
  await shot(page, '5a-esc-closed')
  ok('5a Esc→消失', n5open === 1 && n5a === 0, `open=${n5open} after=${n5a}`)

  // ===== 验收 5b：Enter 空内容 → 消失且不触发 AI =====
  await selectPara()
  await openAi()
  const n5bOpen = await floats()
  await page.keyboard.press('Enter')
  await sleep(600) // aiBusy 胶囊 / Diff 对话框若被触发会出现（role=status 全局多处使用，只认 AI 进度胶囊）
  const n5b = await floats()
  const busy = await page.locator('[role="status"].fixed.z-95', { hasText: '正在' }).count()
  const diff = await page.locator('[role="dialog"]', { hasText: 'AI' }).count()
  const paraAlive = await page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).count()
  await shot(page, '5b-enter-empty-closed')
  ok('5b Enter空内容→消失且不触发AI', n5bOpen === 1 && n5b === 0 && busy === 0 && diff === 0 && paraAlive > 0,
    `open=${n5bOpen} after=${n5b} busy=${busy} diff=${diff} para=${paraAlive}`)

  // ===== 验收 6：图片工具条「修改路径」浮层同样点空白即收 =====
  // 正文末尾另起一段 → / 唤起指令菜单 → Image → 粘贴链接 images/pic.png → Confirm
  const lastLi = page.locator('.ProseMirror > *').last()
  await lastLi.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/image')
  const imgItem = page.locator('.menu-groups li', { hasText: 'Image' }).first()
  await imgItem.waitFor({ state: 'visible', timeout: 5000 })
  await imgItem.click()
  const linkInput = page.locator('.link-input-area input, input.link-input-area').first()
  await linkInput.waitFor({ state: 'visible', timeout: 5000 })
  await linkInput.fill('images/pic.png')
  await page.getByText('Confirm', { exact: false }).first().click()
  const img = page.locator('.ProseMirror img[src*="images/pic.png"]')
  await img.waitFor({ state: 'visible', timeout: 8000 })
  await shot(page, '6-image-inserted')
  // 插入确认后 image-block 处于选中态，crepe 的 .selected::before 覆盖层会把点击命中吞到 wrapper（探针 probe-img2/3 证实）；
  // 真实用户路径 = 先点正文取消选中，再点图片。仍走真实鼠标事件。
  await page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).click()
  await sleep(300)
  await img.click()
  const imgBar = page.locator('[role="toolbar"][aria-label="图片工具"]')
  const barOk = await imgBar.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)
  await shot(page, '6-imgbar')
  // 点「修改路径」→ 浮层
  await imgBar.getByText('修改路径').click()
  const pe = page.locator('[data-nova-float-input] input[aria-label="修改图片引用路径"]')
  const peOk = await pe.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)
  const peV = peOk ? await pe.inputValue() : ''
  await shot(page, '6-pathedit-open')
  await blankClick()
  await sleep(200)
  const n6 = await floats()
  await shot(page, '6-pathedit-closed')
  ok('6 图片修改路径浮层→点空白消失', barOk && peOk && peV === 'images/pic.png' && n6 === 0,
    `imgbar=${barOk} pathedit=${peOk} value="${peV}" after=${n6}`)

  console.log(`\nJS errors captured: ${errors.length ? errors.join(' || ').slice(0, 800) : '(none)'}`)
} catch (e) {
  failed = `${e.message?.slice(0, 300) ?? e}`
  console.log(`RUN-ERROR: ${failed}`)
} finally {
  await browser?.close().catch(() => {})
  // ---------- 杀 dev 实例进程树 ----------
  if (dev.pid) spawn('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { shell: true, stdio: 'ignore' })
  await sleep(1500)
  spawn('taskkill', ['/IM', 'electron.exe', '/T', '/F'], { shell: true, stdio: 'ignore' })
}

// ---------- REPORT.md ----------
const pass = results.filter(r => r.ok).length
const lines = [
  `# T-103 批1 bug #5 AI 胶囊浮层「点空白即收」二次验收 REPORT`,
  ``,
  `- 日期：2026-12-14（FuncTest 独立验收，真实 UI 链路：dev :1420 浏览器演示回退 + Playwright chromium 1.65.2）`,
  `- 实例启动：cd desktop && NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe pnpm dev（dev.log）`,
  `- 结论：**${pass}/${results.length} PASS**${failed !== 'no' ? `（运行中断：${failed}）` : ''}`,
  ``,
  `| # | 验收项 | 结论 | 证据 |`,
  `|---|---|---|---|`,
  ...results.map((r, i) => `| ${i + 1} | ${r.n} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.e} |`),
  ``,
  ...results.map((r, i) => `## ${i + 1} ${r.n} — ${r.ok ? 'PASS' : 'FAIL'}\n\n${r.e}\n\n截图：${i + 1}-${r.n.replace(/[^0-9a-zA-Z一-龥]+/g, '_')}.png 见本目录编号截图（${i + 1}-*.png）。\n`),
]
writeFileSync(path.join(here, 'REPORT.md'), lines.join('\n') + '\n')
console.log(`\n==== ${pass}/${results.length} PASS ==== REPORT.md written`)
process.exit(0)
