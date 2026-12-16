// P2-A/B/C 复验（同口径隔离：独立 NOVA_HOME/CDP 探测端口，nova:// 直载 dist）
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const _pw = await import('file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js')
const chromium = _pw.chromium ?? _pw.default?.chromium
const BASE = 'D:/Projects/2070/nova/verify/run-w7uiux-1217'
const SHOTS = `${BASE}/shots`
const OUT = {}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const dir = `${BASE}/run6`
fs.rmSync(dir, { recursive: true, force: true })
for (const d of [`${dir}/home`, `${dir}/userdata`, `${dir}/vault/projects`, `${dir}/vault/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${dir}/vault/projects/发射系统重构.md`, '---\ntype: project\nstatus: active\npriority: high\nstart: 2026-12-10\ndue: 2026-12-31\ntags: []\nrepo: D:/code/nova-index\n---\n\n# 发射系统重构\n\n把读取路径迁到增量索引上。\n\n## 任务\n\n- [ ] 重建冷启动基准 @2026-12-10 @重要 @紧急\n- [x] 清点五表迁移面 @done:2026-12-14\n- [x] 弃用旧日历视图 @取消\n- [ ] 冻结读写契约 @doing\n  - [ ] 补 FTS NOT 用例 @doing\n- [ ] 预研分片策略 @2026-12-28\n\n## 记录\n\n- 2026-12-16 项目创建\n')
fs.writeFileSync(`${dir}/vault/pages/索引方案.md`, '# 索引方案\n\n增量索引设计要点。\n')
fs.writeFileSync(`${dir}/vault/pages/发布清单.md`, '# 发布清单\n\n发布前逐项核对。\n')
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

// 空闲端口探测
let port
for (let p = 9501; p < 9541; p++) {
  try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(250) }) } catch { port = p; break }
}
const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe', ['--disk-cache-size=1048576', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}/userdata`, 'D:/Projects/2070/nova/desktop/out/main/index.js'], {
  cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe' },
})
let browser
for (let i = 0; i < 60; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break }
  } catch {}
  await sleep(700)
}
const page = browser.contexts()[0].pages()[0]
await page.setViewportSize({ width: 1440, height: 900 })
await sleep(2500)
for (let i = 0; i < 15; i++) {
  const hit = await page.evaluate(`(() => {
    const emb = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('暂不，继续纯对话'))
    if (emb) { emb.click(); return 1 }
    const ob = document.querySelector('[aria-labelledby="nova-onboard-title"]')
    if (ob) { [...ob.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '跳过')?.click(); return 1 }
    const bub = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '知道了')
    if (bub) { bub.click(); return 1 }
    return 0
  })()`)
  if (!hit) break
  await sleep(350)
}
try {
  // 主页 → 项目卡直达
  await page.click('[aria-label="主页"]')
  await page.waitForSelector('[aria-label="主页视图"]', { timeout: 15000 })
  await page.click('[aria-label="打开项目发射系统重构"]')
  await page.waitForSelector('[aria-label="项目详情"]', { timeout: 8000 })
  await sleep(500)

  // P2-A：标题单行测量（每张卡标题 span 宽度/高度/行数）
  OUT.titles = await page.evaluate(`(() => {
    return [...document.querySelectorAll('[data-task]')].map(card => {
      const span = [...card.querySelectorAll('span')].find(s => s.textContent.trim() === card.dataset.task)
      if (!span) return { task: card.dataset.task, noSpan: true }
      const c = getComputedStyle(span)
      const r = span.getBoundingClientRect()
      return { task: card.dataset.task.slice(0, 10), w: Math.round(r.width), h: Math.round(r.height), lines: Math.round(r.height / parseFloat(c.lineHeight || c.fontSize)), ws: c.whiteSpace, ovf: c.overflow }
    })
  })()`)
  await page.screenshot({ path: `${SHOTS}/rv1-kanban-titles.png` })

  // P2-B：done 卡完成日
  OUT.doneCard = await page.evaluate(`(() => {
    const card = [...document.querySelectorAll('[data-task]')].find(n => n.dataset.task === '清点五表迁移面')
    return card ? card.innerText.replace(/\\n/g, ' | ') : 'NO CARD'
  })()`)
  await page.hover('[data-task="清点五表迁移面"]')
  await sleep(350)
  await page.screenshot({ path: `${SHOTS}/rv2-done-card.png` })

  // hover 态操作仍可用（hidden→flex）
  await page.hover('[data-task="重建冷启动基准"]')
  await sleep(350)
  OUT.hoverOps = await page.evaluate(`(() => {
    const card = document.querySelector('[data-task="重建冷启动基准"]')
    return [...card.querySelectorAll('button')].map(b => ({ t: b.innerText.trim().slice(0, 8), vis: getComputedStyle(b).display !== 'none' && getComputedStyle(b).opacity !== '0' }))
  })()`)
  await page.screenshot({ path: `${SHOTS}/rv3-kanban-hover.png` })

  // P2-C：新建项目直达
  await page.click('button:has-text("项目列表")')
  await sleep(700)
  await page.fill('[aria-label="项目名称"]', '回归验证卡')
  await page.keyboard.press('Enter')
  await sleep(2200)
  OUT.createOpensDetail = await page.evaluate(`!!document.querySelector('[aria-label="项目详情"]')`)
  OUT.createToasts = await page.evaluate(`(() => { const t = [...document.querySelectorAll('[class*=toast], [role=status], [role=alert]')].map(n => n.innerText.trim()).filter(Boolean); return t.slice(0, 4) })()`)
  await page.screenshot({ path: `${SHOTS}/rv4-create-open.png` })
} catch (e) {
  OUT.error = String(e && e.stack || e).slice(0, 500)
  await page.screenshot({ path: `${SHOTS}/rv9-error.png` }).catch(() => {})
}
await browser.close().catch(() => {})
spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
await sleep(2000)
fs.rmSync(dir, { recursive: true, force: true })
fs.writeFileSync(`${BASE}/rv-out.json`, JSON.stringify(OUT, null, 1))
console.log(JSON.stringify(OUT, null, 1))
process.exit(0)
