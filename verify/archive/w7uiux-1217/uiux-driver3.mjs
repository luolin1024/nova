// UIUX 终检驱动第 3 轮（续 driver2 截断部分）：面板命令直达消息视图、消息四连拍、设置 projects 行、新建直达复测。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
const _pw = await import('file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js')
const chromium = _pw.chromium ?? _pw.default?.chromium
const BASE = 'D:/Projects/2070/nova/verify/run-w7uiux-1217'
const SHOTS = `${BASE}/shots`
const OUT = {}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const dir = `${BASE}/run3`
fs.rmSync(dir, { recursive: true, force: true })
for (const d of [`${dir}/home`, `${dir}/userdata`, `${dir}/vault/projects`, `${dir}/vault/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${dir}/vault/projects/发射系统重构.md`, '---\ntype: project\nstatus: active\npriority: high\nstart: 2026-12-10\ndue: 2026-12-31\ntags: []\nrepo: D:/code/nova-index\n---\n\n# 发射系统重构\n\n把读取路径迁到增量索引上。\n\n## 任务\n\n- [ ] 重建冷启动基准 @2026-12-10 @重要 @紧急\n- [x] 清点五表迁移面 @done:2026-12-14\n\n## 记录\n\n- 2026-12-16 项目创建\n')
fs.writeFileSync(`${dir}/vault/pages/索引方案.md`, '# 索引方案\n\n增量索引设计要点。\n')
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({
  last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault',
  channels: [{ id: 'ch1', kind: 'mp', name: '老公众号', enabled: false, created_at: 1765000000, last_active_at: 1765600000 }],
}))

const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe', ['--disk-cache-size=1048576', '--remote-debugging-port=9491', `--user-data-dir=${dir}/userdata`, 'D:/Projects/2070/nova/desktop/out/main/index.js'], {
  cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe' },
})
let browser
for (let i = 0; i < 60; i++) {
  try {
    const list = await (await fetch('http://127.0.0.1:9491/json/list')).json()
    if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP('http://127.0.0.1:9491'); break }
  } catch {}
  await sleep(700)
}
const page = browser.contexts()[0].pages()[0]
await page.setViewportSize({ width: 1440, height: 900 })
await sleep(2500)
// 收各弹层：语义检索提示 / 引导卡 / 气泡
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

const dismiss = async () => {
  for (let i = 0; i < 12; i++) {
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
}
try {
  // 面板：消息 → 回车执行高亮命令（打开消息通道）
  await page.keyboard.press('Control+k')
  await sleep(350)
  await page.keyboard.type('消息', { delay: 25 })
  await sleep(550)
  OUT.items = await page.evaluate(`(() => { const ul = document.querySelector('[class*=max-h]'); return ul ? [...ul.querySelectorAll('li')].map(n => n.innerText.trim().slice(0, 30)) : null })()`)
  await page.keyboard.press('Enter')
  await sleep(1800)
  OUT.onMsg = await page.evaluate(`!!document.querySelector('[aria-label="消息通道视图"]')`)
  await dismiss()
  if (!OUT.onMsg) throw new Error('Enter 未达消息视图: ' + (await page.evaluate('document.body.innerText.slice(0,150)')))
  OUT.msgRows = await page.evaluate(`[...document.querySelectorAll('[aria-label="渠道健康条"] > div > button')].map(n => n.innerText.replace(/\\n/g, ' | '))`)
  await page.screenshot({ path: `${SHOTS}/29-messaging-health.png` })
  await page.click('[aria-label="健康条 飞书机器人"]')
  await sleep(500)
  await page.screenshot({ path: `${SHOTS}/30-messaging-feishu-form.png` })
  await page.click('[aria-label="健康条 飞书机器人"]')
  await sleep(250)
  await page.click('[aria-label="健康条 公众号"]')
  await sleep(500)
  OUT.legacyPanel = await page.evaluate(`document.querySelector('[aria-label="公众号 配置"]')?.innerText?.replace(/\\n/g, ' | ')?.slice(0, 300) ?? null`)
  OUT.legacyRowStyle = await page.evaluate(`(() => { const b = document.querySelector('[aria-label="健康条 公众号"]'); const c = getComputedStyle(b); return { opacity: c.opacity, labelColor: getComputedStyle(b.querySelector('span:nth-child(2)')).color } })()`)
  await page.screenshot({ path: `${SHOTS}/31-messaging-legacy.png` })
  await page.click('[aria-label="健康条 公众号"]')
  await sleep(250)
  OUT.archiveStyle = await page.evaluate(`(() => { const el = document.querySelector('[aria-label="消息归档开关"]'); const c = getComputedStyle(el); return { accent: c.accentColor, h: c.height } })()`)
  OUT.otherCheckStyle = await page.evaluate(`(() => { const el = [...document.querySelectorAll('input[type=checkbox]')].find(e => e.getAttribute('aria-label') !== '消息归档开关'); if (!el) return null; return { label: el.getAttribute('aria-label'), accent: getComputedStyle(el).accentColor } })()`)
  await page.click('[aria-label="消息归档开关"]')
  await sleep(800)
  OUT.archiveAfter = await page.evaluate(`document.querySelector('[aria-label="消息归档开关"]').checked`)
  OUT.settingsArchivePersisted = JSON.parse(fs.readFileSync(`${dir}/home/settings.json`, 'utf8')).messaging_archive_enabled
  await page.screenshot({ path: `${SHOTS}/32-messaging-archive-on.png` })
  OUT.inboundEmpty = await page.evaluate(`document.querySelector('[aria-label="还没有入站会话"]')?.innerText ?? null`)

  // 设置弹窗
  await page.keyboard.press('Control+,')
  await sleep(900)
  await dismiss()
  OUT.filesGroupClicked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(n => (n.innerText || '').trim() === '文件与链接'); if (b) b.click(); return !!b })()`)
  await sleep(500)
  await dismiss()
  await sleep(700)
  OUT.projectsRow = await page.evaluate(`(() => {
    const input = [...document.querySelectorAll('input')].find(i => i.id.endsWith('-projects'))
    if (!input) return null
    let r = input; for (let i = 0; i < 4 && r.parentElement; i++) r = r.parentElement
    return { value: input.value, placeholder: input.placeholder, invalid: input.getAttribute('aria-invalid'), text: r.innerText.replace(/\\n/g, ' | ').slice(0, 300) }
  })()`)
  OUT.siblingInputStyles = await page.evaluate(`(() => ['-pages','-tpldir','-projects','-journal'].map(s => {
    const el = [...document.querySelectorAll('input')].find(i => i.id.endsWith(s))
    if (!el) return { id: s, missing: true }
    const c = getComputedStyle(el)
    return { id: s, h: c.height, border: c.borderColor, radius: c.borderRadius, font: c.fontSize, bg: c.backgroundColor }
  }))()`)
  await page.fill('input[id$="-projects"]', 'C:/abs')
  await sleep(350)
  OUT.errColon = await page.evaluate(`[...document.querySelectorAll('[role=alert]')].map(n => n.innerText.trim())`)
  await page.fill('input[id$="-projects"]', 'a/../b')
  await sleep(350)
  OUT.errDots = await page.evaluate(`[...document.querySelectorAll('[role=alert]')].map(n => n.innerText.trim())`)
  OUT.invalidAttr = await page.evaluate(`document.querySelector('input[id$="-projects"]').getAttribute('aria-invalid')`)
  await page.screenshot({ path: `${SHOTS}/33-settings-projects-invalid.png` })
  await page.fill('input[id$="-projects"]', '')
  await sleep(350)
  OUT.errEmpty = await page.evaluate(`(() => ({ invalid: document.querySelector('input[id$="-projects"]').getAttribute('aria-invalid'), alerts: [...document.querySelectorAll('[role=alert]')].length, placeholder: document.querySelector('input[id$="-projects"]').placeholder }))()`)
  await page.screenshot({ path: `${SHOTS}/34-settings-projects-clean.png` })
  await page.keyboard.press('Escape')
  await sleep(400)

  // 新建项目直达复测
  await page.click('[aria-label="项目"]')
  await sleep(800)
  await page.fill('[aria-label="项目名称"]', '回归验证卡')
  await page.keyboard.press('Enter')
  await sleep(2500)
  OUT.createOpensDetail = await page.evaluate(`!!document.querySelector('[aria-label="项目详情"]')`)
  OUT.createToast = await page.evaluate(`(() => { const t = [...document.querySelectorAll('[class*=toast], [role=status], [role=alert]')].map(n => n.innerText.trim()).filter(Boolean); return t.slice(0, 4) })()`)
  await page.screenshot({ path: `${SHOTS}/35-create-open-check.png` })
} catch (e) {
  OUT.error = String(e && e.stack || e).slice(0, 600)
  await page.screenshot({ path: `${SHOTS}/98-error-c.png` }).catch(() => {})
}
await browser.close().catch(() => {})
spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
await sleep(2000)
fs.rmSync(dir, { recursive: true, force: true })
fs.writeFileSync(`${BASE}/out3.json`, JSON.stringify(OUT, null, 1))
console.log(JSON.stringify(OUT, null, 1))
process.exit(0)
