// 探针：图片点击为何不出工具条（真实事件 + 事件路径记录）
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

  // 插入图片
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
  await img.waitFor({ state: 'visible', timeout: 8000 })
  await sleep(400)

  // 事件路径记录（capture 挂 document，根 bubble 挂 crepe-wrap）
  await page.evaluate(() => {
    window.__ev = []
    document.addEventListener('mousedown', e => window.__ev.push(['doc-md', e.target.tagName, String(e.target.className).slice(0, 60), 'pp' + e.eventPhase]), true)
    document.addEventListener('click', e => window.__ev.push(['doc-click', e.target.tagName, String(e.target.className).slice(0, 60)]), true)
    const root = document.querySelector('.crepe-wrap')
    root?.addEventListener('click', e => window.__ev.push(['root-click', e.target.tagName, String(e.target.className).slice(0, 60)]), false)
  })

  const box = await img.boundingBox()
  console.log(`img box: ${JSON.stringify(box)}`)
  const probe = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y)
    return el ? `${el.tagName}.${String(el.className).slice(0, 60)}` : 'none'
  }, [box.x + box.width / 2, box.y + box.height / 2])
  console.log(`elementFromPoint(center): ${probe}`)

  // 尝试 1：真实鼠标点击 img 中心
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await sleep(500)
  let bar = await page.locator('[role="toolbar"][aria-label="图片工具"]').count()
  console.log(`after mouse.click center: imgBar=${bar}, ev=${JSON.stringify(await page.evaluate(() => window.__ev))}`)
  await page.evaluate(() => { window.__ev = [] })

  if (!bar) {
    // 尝试 2：点 image-wrapper
    const wbox = await page.locator('.ProseMirror .image-wrapper').first().boundingBox()
    if (wbox) {
      await page.mouse.click(wbox.x + wbox.width / 2, wbox.y + Math.min(wbox.height / 2, box.y - wbox.y + box.height / 2))
      await sleep(500)
      bar = await page.locator('[role="toolbar"][aria-label="图片工具"]').count()
      console.log(`after wrapper click: imgBar=${bar}, ev=${JSON.stringify(await page.evaluate(() => window.__ev))}`)
      await page.evaluate(() => { window.__ev = [] })
    }
  }
  if (!bar) {
    // 尝试 3：dblclick img
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
    await sleep(500)
    bar = await page.locator('[role="toolbar"][aria-label="图片工具"]').count()
    console.log(`after dblclick: imgBar=${bar}`)
  }
  await page.screenshot({ path: path.join(here, 'probe-final.png') })
} catch (e) {
  console.log(`PROBE-ERROR: ${String(e).slice(0, 400)}`)
} finally {
  await browser?.close().catch(() => {})
  if (dev.pid) spawn('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { shell: true, stdio: 'ignore' })
  await sleep(1200)
  spawn('taskkill', ['/IM', 'electron.exe', '/T', '/F'], { shell: true, stdio: 'ignore' })
}
process.exit(0)
