// 阶段 1 五项 POC spike 驱动器：NOVA_POC=browser 壳 + 控制页按钮逐项触发，收证据。
// 前置：desktop 构建（desktop/out）。证据：.screenshots/poc-*.png + verify/run-browser-poc-20261210/。
// 运行：node verify/desktop-browser-poc.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shotDir = path.join(repo, '.screenshots')
const outDir = path.join(repo, 'verify', 'run-browser-poc-20261210')
// 固定 userData：POC1 登录态跨重启验证依赖同一 Chromium 存储根
const userData = mkdtempSync(path.join(os.tmpdir(), 'nova-poc-userdata-'))

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

mkdirSync(outDir, { recursive: true })

const launch = async () => {
  const app = await _electron.launch({
    args: ['--user-data-dir=' + userData, path.join(desktop, 'out', 'main', 'index.js')],
    cwd: desktop,
    env: { ...process.env, NOVA_POC: 'browser' },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  await win.waitForFunction(() => document.getElementById('bar')?.children.length > 0, undefined, { timeout: 20_000 })
  return { app, win }
}

/** 等控制页日志出现指定片段（act() 同步落 log 元素） */
const waitLog = async (win, fragment, timeout = 30_000) => {
  await win.waitForFunction(
    'frag => (document.getElementById("log")?.textContent || "").includes(frag)',
    fragment,
    { timeout },
  )
}

const results = []
const report = (name, err) => {
  results.push({ name, ok: !err })
  console.log(`${err ? '✗' : '✓'} ${name}${err ? ` — ${err.message}` : ''}`)
}

// ---------- 第一段：写入登录态 + POC2/3/4/5 ----------
let app = null
let win = null
try {
  ;({ app, win } = await launch())
  console.log('[poc] 壳已启动（NOVA_POC=browser）')

  // POC1 写入：persist:web 分区 localStorage + cookie
  await win.evaluate(() => poc1())
  await waitLog(win, 'POC1 已写入')
  assert.ok(existsSync(path.join(shotDir, 'poc-1-login-before.png')), 'POC1 before 截图缺失')
  report('POC1a 登录态写入（persist:web localStorage+cookie）', null)

  // POC2：本地 SPA（file:// 静态壳 → JS 渲染出正文；HTTP 抓取同文件只有空 #app）
  await win.evaluate(() => spa())
  await waitLog(win, 'POC2 SPA 渲染文本')
  const spaText = await win.evaluate(() => document.getElementById('log').textContent)
  assert.ok(!spaText.includes('(无 #app)'), 'SPA 未渲染出内容')
  const spaFile = readFileSync(path.join(repo, 'desktop', 'poc', 'spa.html'), 'utf8')
  assert.ok(existsSync(path.join(shotDir, 'poc-2-spa-rendered.png')), 'POC2 截图缺失')
  writeFileSync(
    path.join(outDir, 'spa-shell-vs-rendered.txt'),
    '== 静态源码（HTTP 抓取视角，无正文） ==\n' + spaFile + '\n\n== 浏览器渲染后 #app 文本（运行日志） ==\n' + spaText,
  )
  report('POC2 SPA 渲染（抓取壳 vs 浏览器渲染，对比证据落 spa-shell-vs-rendered.txt）', null)

  // POC3：划线注入
  await win.evaluate(() => poc3())
  await waitLog(win, 'POC3 annotation.json')
  const annotation = JSON.parse(readFileSync(path.join(outDir, 'annotation.json'), 'utf8'))
  assert.equal(annotation.target.selector[0].exact, 'embedded browser viewport', 'TextQuoteSelector 不符')
  assert.ok(annotation.target.selector[0].prefix.length > 0, 'prefix 缺失')
  await win.evaluate(() => poc4())
  let md = null
  for (let i = 0; i < 40 && !md; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      md = readFileSync(path.join(outDir, 'article.md'), 'utf8')
    } catch {
      const t = await win.evaluate(() => document.getElementById('log').textContent)
      if (t.includes('extract ✗')) {
        console.log('EXTRACT-FAIL-LOG:', t.slice(0, 400))
        break
      }
    }
  }
  assert.ok(md, 'article.md 未产出（见 EXTRACT-FAIL-LOG）')
  assert.ok(md.includes('# '), 'article.md 无标题')
  assert.ok(md.length > 300, `article.md 正文过短：${md.length}`)
  assert.ok(existsSync(path.join(shotDir, 'poc-4-extract.png')), 'POC4 截图缺失')
  report(`POC4 存入知识库（Readability+Turndown → article.md ${md.length} 字符）`, null)

  // POC5 下载：will-download → 系统下载目录 + toast
  await win.evaluate(() => act('download'))
  await win.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('下载完成')),
    undefined,
    { timeout: 20_000 },
  )
  await win.evaluate(() => act('shot', { name: '5-download-toast', target: 'window' }))
  assert.ok(existsSync(path.join(shotDir, 'poc-5-download-toast.png')), 'POC5 下载截图缺失')
  report('POC5a 下载（系统下载目录 + toast 事件）', null)

  // POC5 _blank：新「标签」视图
  await win.evaluate(() => act('blank', { url: 'https://example.com/' }))
  await new Promise((r) => setTimeout(r, 4000))
  await win.evaluate(() => act('shot', { name: '5-blank-tab', target: 'window' }))
  assert.ok(existsSync(path.join(shotDir, 'poc-5-blank-tab.png')), 'POC5 blank 截图缺失')
  report('POC5b target=_blank → 新标签视图（右半分屏）', null)

  // POC5 权限：默认拒 → denied
  await win.evaluate(() => perm())
  await waitLog(win, 'POC5 权限')
  const permState = await win.evaluate(() => document.getElementById('log').textContent)
  assert.ok(permState.includes('denied'), `权限未拒绝：${permState}`)
  assert.ok(existsSync(path.join(shotDir, 'poc-5-permission-denied.png')), 'POC5 权限截图缺失')
  report('POC5c 权限请求默认拒（Notification → denied）', null)

  await app.close()
  console.log('[poc] 第一段完成，重启壳验证登录态持久...')
} catch (e) {
  report('第一段（POC1 写入 + POC2-5）', e)
  try { await app?.close() } catch {}
}

// ---------- 第二段：重启 → 读回登录态 ----------
try {
  ;({ app, win } = await launch())
  await win.evaluate(() => poc1read())
  await waitLog(win, 'POC1 读回')
  const logText = await win.evaluate(() => document.getElementById('log').textContent)
  const parsed = JSON.parse(logText.slice(logText.indexOf('{')))
  assert.ok(parsed.local && parsed.local.startsWith('poc-login-'), `localStorage 未持久：${logText}`)
  assert.equal(parsed.cookie, parsed.local, 'cookie 与 localStorage 不一致')
  assert.ok(existsSync(path.join(shotDir, 'poc-1-login-after-restart.png')), 'POC1 after 截图缺失')
  report('POC1b 重启后会话仍有效（localStorage+cookie 跨进程重启存活）', null)
  await app.close()
} catch (e) {
  report('POC1b 重启读回', e)
  try { await app?.close() } catch {}
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? ' —— 存在失败项' : ''}`)
process.exit(failed.length ? 1 : 0)
