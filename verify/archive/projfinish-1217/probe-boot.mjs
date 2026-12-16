// 探针：隔离实例冷启动后页面真实状态（DOM 文本 / rail 钮 / 主页挂载），诊断 spec 首步扑空
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const { chromium } = await import('file:///C:/Users/jasper.luo/.omp/wt/tb4b35f920/m/verify/e2e/node_modules/@playwright/test/index.js')

const ROOT = 'C:/Users/jasper.luo/.omp/wt/tb4b35f920/m'
const dir = `${ROOT}/verify/run-projfinish-1217/probe-boot`
fs.rmSync(dir, { recursive: true, force: true })
fs.mkdirSync(`${dir}/home`, { recursive: true })
fs.mkdirSync(`${dir}/userdata`, { recursive: true })
fs.mkdirSync(`${dir}/vault/projects`, { recursive: true })
fs.writeFileSync(
  `${dir}/vault/projects/索引重构.md`,
  ['---', 'type: project', 'status: active', 'priority: high', 'start: ', 'due: ', 'tags: []', 'repo: ', '---', '', '# 索引重构', '', '把读取路径迁到增量索引上。', '', '## 文档', '', '## 任务', '', '- [ ] 任务甲', '', '## 记录', '', '- 2026-12-17 创建项目卡', ''].join('\n'),
)
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const PORT = 9419
const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe', [`--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}/userdata`, `${ROOT}/desktop/out/main/index.js`], {
  cwd: `${ROOT}/desktop`,
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://127.0.0.1:1420' },
})

const sleep = ms => new Promise(r => setTimeout(r, ms))
let browser
try {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
        break
      }
    } catch {}
    await sleep(1000)
  }
  const page = browser.contexts()[0].pages()[0]
  for (const wait of [3000, 5000, 8000, 12000]) {
    await sleep(wait === 3000 ? 3000 : 3000)
    const state = await page.evaluate(`(() => ({
      ready: document.readyState,
      text: (document.body.innerText || '').slice(0, 400).replace(/\\n/g, ' | '),
      consent: !!document.querySelector('[aria-labelledby="nova-consent-title"]'),
      home: !!document.querySelector('[aria-label="主页视图"]'),
      rail: [...document.querySelectorAll('[aria-label="工作模式"] button')].map(b => b.getAttribute('aria-label')),
      card: !!document.querySelector('[aria-label="打开项目索引重构"]'),
      vaultText: (document.querySelector('[aria-label="主页视图"]')?.innerText || '').slice(0, 200),
    }))()`)
    console.log(`--- t≈${wait}s ---`)
    console.log(JSON.stringify(state, null, 1))
    if (state.card) break
  }
} finally {
  if (child.pid) spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  await sleep(3000)
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
