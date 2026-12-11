// UIUX 三面审查驱动（CLAUDE.md 规则 11）：窗口 chrome 六钮行 / 设置新布局 / Ribbon 左下。
// 起 desktop/out 壳 + nova-core sidecar（NOVA_CORE_CMD 指 D:/navo-target-qa/debug），renderer
// = 常驻 vite devUrl :1420。证据：.screenshots/uiux-*.png + 本目录 measures.json。
// 运行：node verify/run-uiux-1211/uiux-review.mjs
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
const require = createRequire('D:/Projects/2070/nova/app/package.json')
const { _electron } = require('playwright')

const repo = 'D:/Projects/2070/nova'
const desktop = path.join(repo, 'desktop')
const OUT = path.join(repo, '.screenshots')
const runDir = path.join(repo, 'verify', 'run-uiux-1211')
const userData = path.join(runDir, 'userdata')
const novaHome = path.join(runDir, 'novahome')
for (const d of [OUT, userData, novaHome]) fs.mkdirSync(d, { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const measures = { chrome: {}, settings: { groups: {} }, ribbon: {}, checks: {} }

const electronApp = await _electron.launch({
  args: ['--user-data-dir=' + userData, path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: {
    ...process.env,
    ELECTRON_RENDERER_URL: 'http://localhost:1420',
    NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe',
    NOVA_HOME: novaHome,
  },
})
const page = await electronApp.firstWindow()
await page.waitForLoadState('domcontentloaded')
await sleep(3000)

// 首启一次性弹窗（匿名统计同意框）；首跑页 =「打开一个知识库」→ 载入示例库（原生文件夹
// 选择对话框会挂住驱动，绝不点「打开知识库文件夹」）
const consent = page.locator('button:has-text("继续")')
if (await consent.count()) { await consent.first().click({ timeout: 3000 }).catch(() => {}) }
await sleep(1500)
const sample = page.locator('button:has-text("载入示例库")').first()
if (await sample.count()) { await sample.click({ timeout: 3000 }).catch(() => {}) }
await sleep(4000) // 示例库复制 + 打开
await page.waitForSelector('nav[aria-label="工作模式"]', { timeout: 30000 })
await sleep(2500) // 等库装载/首屏稳定
// 兜底：示例库已开但无笔记标签时，chrome 行（标签条带宿主）可能不渲染——点开一篇示例笔记
if (!(await page.locator('[role="group"][aria-label="窗口控制"]').count())) {
  for (const t of ['缓慢阅读的实践', '卡片笔记写作法', '费曼']) {
    const item = page.locator(`text=${t}`).first()
    if (await item.count()) { await item.click({ timeout: 3000 }).catch(() => {}); break }
  }
  await sleep(2000)
}

// ---------- 面 1：窗口 chrome 六钮行 ----------
const chrome = page.locator('[role="group"][aria-label="窗口控制"]')
if (await chrome.count()) {
  const box = await chrome.boundingBox()
  const btns = []
  for (const b of await chrome.locator('button').all()) {
    const label = await b.getAttribute('aria-label')
    const bb = await b.boundingBox()
    const svg = b.locator('svg.nova-icon')
    const svgBox = await svg.boundingBox()
    const filled = await svg.evaluate(el => el.getAttribute('style') || '')
    btns.push({ label, x: bb.x, y: bb.y, w: bb.width, h: bb.height, svgW: svgBox?.width, svgH: svgBox?.height, filled })
  }
  measures.chrome = { box, btns }
  // 整行 + 上下文（标题/标签行）：clip 行区域外扩
  const clip = { x: Math.max(0, box.x - 560), y: Math.max(0, box.y - 10), width: 560 + box.width, height: box.height + 20 }
  await page.screenshot({ path: `${OUT}/uiux-chrome-row.png`, clip })
  for (const [key, sel] of [['feedback', '反馈'], ['github', 'GitHub'], ['close', '关闭'], ['panel', '面板开/收']]) {
    const b = chrome.locator(`button[aria-label^="${sel}"]`)
    if (await b.count()) {
      await b.hover()
      await sleep(400)
      await page.screenshot({ path: `${OUT}/uiux-chrome-row-hover-${key}.png`, clip })
    }
  }
  await chrome.locator('button').first().hover().catch(() => {})
  // 反馈浮层开/关（交互路径）
  await chrome.locator('button[aria-label="反馈"]').click()
  await sleep(600)
  const fb = page.locator('text=快速反馈').first()
  measures.checks.feedbackOpens = await fb.isVisible().catch(() => false)
  await page.screenshot({ path: `${OUT}/uiux-feedback-dialog.png` })
  await page.keyboard.press('Escape')
  await sleep(400)
  measures.checks.feedbackEscCloses = !(await fb.isVisible().catch(() => false))
} else {
  measures.chrome = { missing: true }
}

// ---------- 面 2：设置弹窗 ----------
await page.locator('nav[aria-label="工作模式"] button[aria-label^="设置"]').click()
await page.waitForSelector('[role="dialog"]', { timeout: 10000 })
await sleep(800)
const dialog = page.locator('[role="dialog"]')
const dBox = await dialog.boundingBox()
measures.settings.dialogBox = dBox
await page.screenshot({ path: `${OUT}/uiux-settings-dialog.png` })

const navBtns = page.locator('nav[aria-label="设置分组"] button')
const navLabels = await navBtns.allTextContents()
measures.settings.navLabels = navLabels
const contentCol = dialog.locator('.max-w-3xl')

const shotGroup = async (key, tabKey) => {
  await sleep(500)
  const colBox = await contentCol.boundingBox().catch(() => null)
  let rows = []
  if (colBox) {
    rows = await contentCol.locator('.flex.items-start.gap-6').evaluateAll(els =>
      els.map(el => {
        const r = el.getBoundingClientRect()
        const labelCol = el.querySelector('.w-64')
        const ctrl = labelCol?.nextElementSibling
        const lr = labelCol?.getBoundingClientRect()
        const cr = ctrl?.getBoundingClientRect()
        const input = ctrl?.querySelector('input, textarea')
        const ir = input?.getBoundingClientRect()
        return { rowH: Math.round(r.height), labelW: lr ? Math.round(lr.width) : null, ctrlX: cr ? Math.round(cr.x - r.x) : null, ctrlW: cr ? Math.round(cr.width) : null, inputW: ir ? Math.round(ir.width) : null }
      }),
    )
  }
  measures.settings.groups[key] = { colBox, rows }
  await contentCol.evaluate(el => el.scrollTo(0, 0)).catch(() => {})
  await sleep(200)
  const shot = tabKey ? `${OUT}/uiux-settings-${key}-${tabKey}.png` : `${OUT}/uiux-settings-${key}.png`
  if (colBox) await contentCol.screenshot({ path: shot }).catch(async () => dialog.screenshot({ path: shot }))
  else await dialog.screenshot({ path: shot })
}

for (const g of navLabels) {
  await navBtns.filter({ hasText: g }).first().click()
  await sleep(400)
  if (g === 'AI') {
    const tabs = await dialog.locator('[role="tab"]').allTextContents()
    measures.settings.aiTabs = tabs
    for (const t of tabs) {
      await dialog.locator('[role="tab"]', { hasText: t }).click()
      await shotGroup('ai', t)
    }
  } else {
    const map = { 外观: 'appearance', 账号: 'account', 插件: 'plugins', 编辑器: 'editor', 文件与链接: 'files', 快捷键: 'shortcuts', 隐私: 'privacy', 关于: 'about' }
    await shotGroup(map[g] ?? g)
  }
}
await navBtns.filter({ hasText: '外观' }).first().click()
await sleep(300)

// 大屏 2560：设窗口边界 → 弹窗/内容列/输入上限表现
const orig = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())
await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 0, y: 0, width: 2560, height: 1300 }))
await sleep(1200)
const dBoxWide = await dialog.boundingBox()
measures.settings.dialogBoxWide = dBoxWide
await page.screenshot({ path: `${OUT}/uiux-settings-wide-dialog.png` })
await contentCol.screenshot({ path: `${OUT}/uiux-settings-wide-appearance.png` })
await navBtns.filter({ hasText: '文件与链接' }).first().click()
await sleep(400)
await page.screenshot({ path: `${OUT}/uiux-settings-wide-files.png` })
await navBtns.filter({ hasText: 'AI' }).first().click()
await sleep(300)
await dialog.locator('[role="tab"]', { hasText: '模型对接' }).click()
await sleep(400)
await page.screenshot({ path: `${OUT}/uiux-settings-wide-ai.png` })
await electronApp.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setBounds(b), orig)
await sleep(800)

// Esc 关闭 + 焦点回还（交互流畅性）
await page.keyboard.press('Escape')
await sleep(400)
measures.checks.settingsEscCloses = !(await dialog.isVisible().catch(() => false))
measures.checks.focusAfterClose = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? 'none')

// ---------- 面 3：Ribbon 左下 ----------
const rail = page.locator('nav[aria-label="工作模式"]')
const railBox = await rail.boundingBox()
const bottomBlock = rail.locator('.mt-auto')
const bbBox = await bottomBlock.boundingBox()
const vaultBtn = rail.locator('button[aria-label="切换知识库"]')
const setBtn = rail.locator('button[aria-label^="设置"]')
const vb = await vaultBtn.boundingBox()
const sb = await setBtn.boundingBox()
measures.ribbon = { railW: railBox.width, railH: railBox.height, bottomBlock: bbBox, vaultBtn: vb, setBtn: sb, railBottomPad: railBox.y + railBox.height - (sb.y + sb.height) }
const bottomClip = { x: railBox.x, y: Math.max(0, railBox.y + railBox.height - 140), width: railBox.width, height: Math.min(140, railBox.height) }
await page.screenshot({ path: `${OUT}/uiux-ribbon-bottom-wide.png`, clip: bottomClip })
await rail.screenshot({ path: `${OUT}/uiux-ribbon-wide.png` })
await page.locator('button[title="收起模式栏"]').click()
await sleep(700)
const railNarrow = await rail.boundingBox()
measures.ribbon.narrowW = railNarrow.width
const bottomClipN = { x: railNarrow.x, y: Math.max(0, railNarrow.y + railNarrow.height - 140), width: railNarrow.width, height: Math.min(140, railNarrow.height) }
await page.screenshot({ path: `${OUT}/uiux-ribbon-bottom-narrow.png`, clip: bottomClipN })
await rail.screenshot({ path: `${OUT}/uiux-ribbon-narrow.png` })
// 弹层形态（库菜单开）
await vaultBtn.click()
await sleep(500)
await page.screenshot({ path: `${OUT}/uiux-ribbon-vault-menu.png` })
await page.keyboard.press('Escape')
await sleep(300)
// 恢复展开态（默认口径）
const expandBtn = page.locator('button[title="展开模式栏"]')
if (await expandBtn.count()) { await expandBtn.click(); await sleep(500) }

// 看门狗：驱动卡死（如原生对话框）时硬退，防外层 timeout 杀 shell 不留痕
setTimeout(() => {
  console.log('WATCHDOG TIMEOUT')
  fs.writeFileSync(path.join(runDir, 'measures.json'), JSON.stringify(measures, null, 2))
  electronApp.close().catch(() => {})
  setTimeout(() => process.exit(2), 5000).unref()
}, 150_000).unref()

fs.writeFileSync(path.join(runDir, 'measures.json'), JSON.stringify(measures, null, 2))
console.log('DONE measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
