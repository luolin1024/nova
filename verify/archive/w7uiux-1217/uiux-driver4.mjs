import fs from 'node:fs'
import { spawn } from 'node:child_process'
const _pw = await import('file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js')
const chromium = _pw.chromium ?? _pw.default?.chromium
const BASE = 'D:/Projects/2070/nova/verify/run-w7uiux-1217'
const dir = `${BASE}/run5`
fs.rmSync(dir, { recursive: true, force: true })
for (const d of [`${dir}/home`, `${dir}/userdata`, `${dir}/vault/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${dir}/vault/pages/只有一篇.md`, '# 只有一篇\n\n空项目场景。\n')
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe', ['--disk-cache-size=1048576', '--remote-debugging-port=9495', `--user-data-dir=${dir}/userdata`, 'D:/Projects/2070/nova/desktop/out/main/index.js'], {
  cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe' },
})
let browser
for (let i = 0; i < 60; i++) {
  try {
    const list = await (await fetch('http://127.0.0.1:9495/json/list')).json()
    if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP('http://127.0.0.1:9495'); break }
  } catch {}
  await new Promise(r => setTimeout(r, 700))
}
const page = browser.contexts()[0].pages()[0]
await page.setViewportSize({ width: 1440, height: 900 })
await new Promise(r => setTimeout(r, 2500))
for (let i = 0; i < 15; i++) {
  const hit = await page.evaluate(`(() => {
    const emb = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('暂不，继续纯对话'))
    if (emb) { emb.click(); return 1 }
    const ob = document.querySelector('[aria-labelledby="nova-onboard-title"]')
    if (ob) { [...ob.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '跳过')?.click(); return 1 }
    return 0
  })()`)
  if (!hit) break
  await new Promise(r => setTimeout(r, 350))
}
await page.click('[aria-label="项目"]')
await new Promise(r => setTimeout(r, 900))
const out = {}
out.emptyText = await page.evaluate(`document.querySelector('[aria-label="项目视图"]')?.innerText?.slice(0, 200) ?? null`)
await page.screenshot({ path: `${BASE}/shots/39-projects-empty-state.png` })
await browser.close().catch(() => {})
spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
await new Promise(r => setTimeout(r, 2000))
fs.rmSync(dir, { recursive: true, force: true })
console.log(JSON.stringify(out))
process.exit(0)
