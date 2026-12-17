// T-158 临时探针：AI 标签打不开时取证页面实态（跑完即清，不入库）
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from '@playwright/test'
import { spawn } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '../..')
const RUN = path.resolve(ROOT, 'verify/run-inject-1217')
const dir = `${RUN}/stage/probe`
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(`${dir}/home`, { recursive: true })
fs.mkdirSync(`${dir}/userdata`, { recursive: true })
fs.mkdirSync(`${dir}/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/vault/pages/笔记乙.md`, '# 笔记乙\n\n内容占位。\n')
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
const settings = JSON.parse(fs.readFileSync(`${dir}/home/settings.json`, 'utf8'))
settings.ai_connections = [{ id: 'c1', name: 'E2E 连接', base_url: 'http://127.0.0.1:18799/v1', api_protocol: 'openai' }]
settings.ai_models = [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }]
settings.active_chat_model_id = 'm1'
settings.active_embed_model_id = null
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify(settings))

let port = 9491
for (; port < 9541; port++) {
  try { await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(600) }); continue } catch {}
  break
}
const stderr = fs.openSync(`${RUN}/probe-stderr.log`, 'a')
const child = spawn(process.env.ELECTRON ?? path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
  [`--remote-debugging-port=${port}`, `--user-data-dir=${dir}/userdata`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', stderr, stderr], env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' } })

let browser = null
for (let i = 0; i < 90; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    if (list.some((t) => t.type === 'page')) {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      break
    }
  } catch {}
  await new Promise(r => setTimeout(r, 1000))
}
const page = browser.contexts()[0].pages()[0]
await new Promise(r => setTimeout(r, 6000))
const modeBtns = await page.evaluate(`[...document.querySelectorAll('[aria-label="工作模式"] button')].map(b => b.getAttribute('aria-label') + ':' + (b.offsetParent !== null))`)
console.log('modeBtns:', JSON.stringify(modeBtns))
console.log('modeBar:', await page.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`))
console.log('bodyHead:', JSON.stringify((await page.evaluate(`document.body.innerText`)).slice(0, 600)))
await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click(); true`)
await new Promise(r => setTimeout(r, 2500))
console.log('afterClick section:', await page.evaluate(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`))
console.log('textareas:', await page.evaluate(`[...document.querySelectorAll('textarea')].map(t => t.offsetParent !== null).length`))
fs.mkdirSync(`${RUN}/shots`, { recursive: true })
fs.writeFileSync(`${RUN}/shots/probe-state.png`, await page.screenshot())
try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
await browser.close().catch(() => {})
process.exit(0)
