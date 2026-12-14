import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.on('console', m => console.log(`[${m.type()}]`, m.text().slice(0, 300)))
page.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 300)))
await page.addInitScript(() => {
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: () => 1,
    invoke: (cmd) =>
      cmd === 'feedback_submit' || cmd === 'plugin:event|listen'
        ? Promise.resolve(null)
        : Promise.reject(new Error('qa-stub: ' + cmd)),
  }
})
await page.goto('http://localhost:1420', { waitUntil: 'domcontentloaded' })
await sleep(2500)
console.log('hasInternals:', await page.evaluate(() => '__TAURI_INTERNALS__' in window))
console.log('bodyText head:', (await page.locator('body').innerText()).slice(0, 400).replace(/\n+/g, ' | '))
await page.screenshot({ path: path.join(here, 'u0-diag.png') })
await browser.close()
console.log('DONE')
