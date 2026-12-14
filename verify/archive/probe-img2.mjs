// 探针2：image-wrapper 子元素命中面（哪一层挡住 img）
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
  await page.locator('.ProseMirror img[src*="images/pic.png"]').waitFor({ timeout: 8000 })
  await sleep(400)

  const dump = await page.evaluate(() => {
    const wrap = document.querySelector('.ProseMirror .image-wrapper')
    const out = []
    const walk = (el, d) => {
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      out.push(`${'  '.repeat(d)}<${el.tagName.toLowerCase()} class="${el.className}" box=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)}x${Math.round(r.height)} pe=${cs.pointerEvents} pos=${cs.position} z=${cs.zIndex}`)
      for (const c of el.children) walk(c, d + 1)
    }
    if (wrap) walk(wrap, 0)
    // 命中链：中心点所有层
    const img = document.querySelector('.ProseMirror img[src*="images/pic.png"]')
    const ir = img?.getBoundingClientRect()
    const stack = ir ? document.elementsFromPoint(ir.x + ir.width / 2, ir.y + ir.height / 2).map(e => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 50)}(pe=${getComputedStyle(e).pointerEvents})`) : []
    return { tree: out.join('\n'), stack }
  })
  console.log(dump.tree)
  console.log('hit stack at img center:\n' + dump.stack.join('\n'))
} catch (e) {
  console.log(`PROBE-ERROR: ${String(e).slice(0, 400)}`)
} finally {
  await browser?.close().catch(() => {})
  if (dev.pid) spawn('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { shell: true, stdio: 'ignore' })
  await sleep(1200)
  spawn('taskkill', ['/IM', 'electron.exe', '/T', '/F'], { shell: true, stdio: 'ignore' })
}
process.exit(0)
