// 探针（归档 verify/archive/）：s32 AC1 后 UI 状态漂移排查——沿真实 harness（dismissConsent），
// 逐秒 dump tabs/URL 栏，并转发 main 进程 stdout/stderr（抓主进程报错）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { _electron } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '../..')
const dir = `${ROOT}/verify/run-review/e2e/probe-s32`
try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 上一轮残留进程占用：跳过（settings/home 已存在即可复用） */ }
fs.mkdirSync(`${dir}/home`, { recursive: true })
fs.mkdirSync(`${dir}/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/vault/pages/主页.md`, `# 主页\n\n[划线验证页](http://127.0.0.1:18637/annotate)\n`)
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(fs.readFileSync(`${ROOT}/desktop/fixtures/annotate.html`))
})
await new Promise(r => server.listen(18637, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
console.log('WIN-URL:', await (await app.firstWindow()).url())
const child = app.process()
child.stdout?.on('data', d => process.stdout.write('[main] ' + d))
win.on('console', msg => { const t = msg.text();  process.stdout.write('[ui] ' + t + '\n') })
for (let round = 0; round < 3; round++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('划线验证页'))?.click()`)
  await new Promise(r => setTimeout(r, 5000))
  const st = await win.evaluate(`JSON.stringify({ urlbar: !!document.querySelector('[aria-label="网页地址"]'), tabs: [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent) })`).catch(e => 'EVALFAIL')
  console.log(`round${round}`, st)
  if (st !== 'EVALFAIL' && JSON.parse(st).urlbar) break
}
await app.close().catch(() => {})
server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
