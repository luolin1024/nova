// UI chrome 三件截图证据（FixChrome 批切片三）：专注钮无边框图标化 / logo 展开态 / 切库钮库名+箭头。
// 运行（需 vite dev 已在 1420 端口）：node --experimental-default-type=module verify/archive/ui-chrome-check.mjs
// 或 NODE 无关：本脚本用 createRequire 锚定 app/node_modules 解析 playwright。
import { createRequire } from 'node:module'
import fs from 'node:fs'
const require = createRequire('D:/Projects/2070/nova/app/package.json')
const { chromium } = require('playwright')

const OUT = 'D:/Projects/2070/nova/.screenshots'
fs.mkdirSync(OUT, { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
await page.goto('http://localhost:1420', { waitUntil: 'networkidle' })
await page.waitForSelector('nav[aria-label="工作模式"]', { timeout: 15000 })
await sleep(1500) // 等演示库装载
// 首启一次性弹窗：匿名使用统计同意框（fresh profile 每次出现）——直接「继续」
const consent = page.locator('button:has-text("继续")')
if (await consent.count()) await consent.click({ timeout: 3000 }).catch(() => {})
await sleep(1000)

// 打开一篇演示笔记（树默认态不确定：两个候选 + 兜底今日笔记钮）
for (const t of ['缓慢阅读的实践', '卡片笔记写作法', '2026-11-25']) {
  const item = page.locator(`text=${t}`).first()
  if (await item.count()) {
    try {
      await item.click({ timeout: 3000 })
      break
    } catch { /* 下一个候选 */ }
  }
}
await page.waitForSelector('[aria-label^="专注"]', { timeout: 10000 })
await sleep(800) // 等编辑器/路径行稳定

const nav = page.locator('nav[aria-label="工作模式"]')
const navW = await nav.evaluate(el => el.getBoundingClientRect().width)
const assert = (ok, msg) => { if (!ok) { console.error('FAIL:', msg); process.exitCode = 1 } else console.log('ok:', msg) }
assert(navW > 100, `列1 默认展开（宽 ${Math.round(navW)}px > 100）`)

// 证据 1：专注钮（默认 + hover）
const focusBtn = page.locator('[aria-label^="专注"]')
const docbar = page.locator('.h-docbar').first()
await docbar.screenshot({ path: `${OUT}/ui-chrome-focus-idle.png` })
await focusBtn.hover()
await sleep(400)
await docbar.screenshot({ path: `${OUT}/ui-chrome-focus-hover.png` })
const bw = await focusBtn.evaluate(el => getComputedStyle(el).borderWidth)
const focusText = await focusBtn.evaluate(el => el.textContent.trim())
assert(bw === '0px', `专注钮无边框（border-width=${bw}）`)
assert(focusText === '', `专注钮无文字（textContent="${focusText}"）`)
await focusBtn.evaluate(el => el.blur())

// 证据 2：logo 展开态（整窗）
await page.screenshot({ path: `${OUT}/ui-chrome-logo-wide.png` })

// 证据 3：切库钮库名 + 上下箭头
const vaultBtn = page.locator('button[aria-label="切换知识库"]')
const vaultText = await vaultBtn.evaluate(el => el.textContent.trim())
assert(vaultText.includes('演示库'), `切库钮显示库名（"${vaultText}"）`)
assert(vaultText.includes('…'), `过长库名中缀截断（"${vaultText}"）`)
const chevronCount = await vaultBtn.locator('svg').count()
assert(chevronCount === 2, `切库钮含库图标+箭头两个 svg（${chevronCount}）`)
await vaultBtn.screenshot({ path: `${OUT}/ui-chrome-vault-btn.png` })

// 持久化：收起 → 刷新仍收起；展开 → 刷新仍展开
await page.locator('button[title="收起模式栏"]').click()
await sleep(500)
assert((await nav.evaluate(el => el.getBoundingClientRect().width)) < 60, '点收起后窄栏')
await page.reload({ waitUntil: 'networkidle' })
await page.waitForSelector('nav[aria-label="工作模式"]')
await sleep(1200)
assert((await page.locator('nav[aria-label="工作模式"]').evaluate(el => el.getBoundingClientRect().width)) < 60, '刷新后仍收起（持久化生效）')
await page.locator('button[title="展开模式栏"]').click()
await sleep(500)
await page.reload({ waitUntil: 'networkidle' })
await page.waitForSelector('nav[aria-label="工作模式"]')
await sleep(1200)
assert((await page.locator('nav[aria-label="工作模式"]').evaluate(el => el.getBoundingClientRect().width)) > 100, '展开后刷新仍展开（持久化生效）')

await browser.close()
console.log(process.exitCode ? 'RESULT: FAIL' : 'RESULT: PASS')
