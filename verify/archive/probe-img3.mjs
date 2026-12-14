// 探针3：先取消选中再点图片，img 是否成为命中目标 & imgBar 是否弹出
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const APP = 'http://localhost:1420'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const waitPort = (port, ms) => new Promise((res, rej) => {
  const t0 = Date.now()
  const tick = () => {
    const s = net.connect(port, '127.0.0.1')
    s.once('connect', () => { s.destroy(); res(true) })
    s.once('error', () => { s.destroy(); if (Date.now() - t0 > ms) rej(new Error('port timeout')); else setTimeout(tick, 500) })
  }
  tick()
})

writeFileSync(path.join(here, 'probe-dev.log'), '')
const dev = spawn('pnpm dev', {
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  shell: true, stdio: ['ignore', 'pipe', 'pipe'],
})
dev.stdout.on('data', c => appendFileSync(path.join(here, 'probe-dev.log'), c.toString()))
dev.stderr.on('data', c => appendFileSync(path.join(here, 'probe-dev.log'), c.toString()))

let browser
try {
  await waitPort(1420, 120000)
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGP8z8Dwn4GBgYGJAQwAHxcCAqmLcG0AAAAASUVORK5CYII=', 'base64')
  await page.route('**/images/pic.png', r => r.fulfill({ contentType: 'image/png', body: PNG }))
  await page.goto(APP, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.ProseMirror', { timeout: 30000 })
  await sleep(600)
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) await cont.click()
  let row = page.locator('[data-row]', { hasText: '卡片笔记写作法' }).first()
  if (!(await row.isVisible().catch(() => false))) {
    await page.locator('[data-row]', { hasText: 'pages' }).first().click()
    await sleep(900)
    row = page.locator('[data-row]', { hasText: '卡片笔记写作法' }).first()
  }
  await row.click()
  await page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).waitFor({ timeout: 10000 })
  await sleep(400)

  await page.locator('.ProseMirror > *').last().click()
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
  await img.waitFor({ timeout: 8000 })
  await sleep(300)

  await page.evaluate(() => {
    window.__ev = []
    document.addEventListener('click', e => window.__ev.push([e.target.tagName, String(e.target.className).slice(0, 40)]), true)
  })

  // 先点正文段落取消 image-block 的选中态
  await page.locator('.ProseMirror p', { hasText: '核心不是卡片数量' }).click()
  await sleep(300)
  const sel1 = await page.evaluate(() => document.querySelector('.milkdown-image-block')?.className)
  console.log(`after paragraph click: block class="${sel1}"`)

  // 再点图片中心
  const box = await img.boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await sleep(500)
  const bar = await page.locator('[role="toolbar"][aria-label="图片工具"]').count()
  console.log(`after img click: imgBar=${bar}, ev=${JSON.stringify(await page.evaluate(() => window.__ev))}`)
  await page.screenshot({ path: path.join(here, 'probe3-final.png') })
} catch (e) {
  console.log(`PROBE-ERROR: ${String(e).slice(0, 400)}`)
} finally {
  await browser?.close().catch(() => {})
  if (dev.pid) spawn('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { shell: true, stdio: 'ignore' })
  await sleep(1200)
  spawn('taskkill', ['/IM', 'electron.exe', '/T', '/F'], { shell: true, stdio: 'ignore' })
}
process.exit(0)
