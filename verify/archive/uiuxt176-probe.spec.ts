// UiuxT176 补充探针：坞「历史对话」下拉实际展开态截图（前次选择器点到了 menu div 本身）。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-uiux-t176-1218')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14586
let vite: ChildProcess | null = null

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

test('坞历史对话下拉展开', async () => {
  test.setTimeout(300000)
  const dir = `${RUN}/stage2`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/靶.md`, '# 靶\n')
  writeHomeConfig(`${dir}/home`, vault)
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 30 && !up; i++) {
    await sleep(1000)
    try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
  }
  expect(up, 'vite 未就绪').toBe(true)
  const app: App = await launchApp(await pickPort(9466), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  try {
    const page = app.page
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载').toBe('ok')
    await page.keyboard.press('Control+j')
    expect(await until(page, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return !!d && d.getClientRects().length > 0 })()`, 8000, 300), '坞开').toBeTruthy()
    await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"] button[aria-haspopup="menu"]')?.click()`)
    await sleep(400)
    const expanded = await page.evaluate(`document.querySelector('aside[aria-label="AI 坞"] button[aria-haspopup="menu"]')?.getAttribute('aria-expanded')`)
    fs.writeFileSync(`${SHOTS}/05b-dock-history-open.png`, await page.screenshot({ timeout: 15000 }))
    expect(expanded, '下拉 aria-expanded=true').toBe('true')
  } finally {
    await stopAll()
    vite?.kill()
    vite = null
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
