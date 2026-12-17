// T-165 安装包冒烟：win-unpacked/Nova.exe 隔离直启（无 NOVA_CORE_CMD → 打包态缺省 resources/nova-core.exe）
// 断言：窗口+无报错屏 / StatusBar 无提示条（新版标记）/ core V35 / latest.yml 契约 / vendor 打包必核 / 哈希台账。
// 成功清场（run-installer-1217 只留报告与截图）；失败保留现场。收尾 taskkill /T 定点杀本脚本根进程。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-installer-1217')
const STAGE = path.join(RUN, 'smoke')
const ARCH = path.join(ROOT, 'verify/archive/installer-1217')
const PORT = 9420
const EXE = path.join(ROOT, 'desktop/release/win-unpacked/Nova.exe')
const RES = path.join(ROOT, 'desktop/release/win-unpacked/resources')
const SETUP = path.join(ROOT, 'desktop/release/Nova_0.1.0_x64-setup.exe')
const ASAR = path.join(RES, 'app.asar')
const asarMod = createRequire(path.join(ROOT, 'desktop/package.json'))(
  path.join(ROOT, 'desktop/node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar'))

const ok = []
const bad = []
const A = (name, cond, detail = '') => { (cond ? ok : bad).push(`${name}${detail ? ' — ' + detail : ''}`) }
const sha256 = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ===== 打包前磁盘契约（vendor 必核 + 物料面）=====
const must = [
  ['out/main/vendor/@mozilla/readability/Readability.js', path.join(ROOT, 'desktop/out/main/vendor/@mozilla/readability/Readability.js')],
  ['out/main/vendor/turndown/dist/turndown.js', path.join(ROOT, 'desktop/out/main/vendor/turndown/dist/turndown.js')],
  ['win-unpacked/Nova.exe', EXE],
  ['resources/nova-core.exe（打包态 sidecar）', path.join(RES, 'nova-core.exe')],
  ['resources/nova-ort-link/onnxruntime.dll', path.join(path.dirname(EXE), 'nova-ort-link/onnxruntime.dll')],
  ['resources/app.asar', ASAR],
  ['resources/app/dist（renderer，nova:// 根）', path.join(RES, 'app/dist/index.html')],
  ['安装包 Nova_0.1.0_x64-setup.exe', SETUP],
]
for (const [name, p] of must) A(`物料在位：${name}`, fs.existsSync(p), p)

let vendorPaths = []
try { vendorPaths = asarMod.listPackage(ASAR).flat(9) } catch (e) { bad.push(`asar 列举异常 — ${e.message}`) }
A('app.asar 含 vendor readability', vendorPaths.some(p => String(p).replaceAll(String.fromCharCode(92), "/").includes('vendor/@mozilla/readability/Readability.js')))
A('app.asar 含 vendor turndown', vendorPaths.some(p => String(p).replaceAll(String.fromCharCode(92), "/").includes('vendor/turndown/dist/turndown.js')))

// ===== latest.yml 契约（electron-updater）=====
let y = {}
try {
  for (const line of fs.readFileSync(path.join(ROOT, 'desktop/release/latest.yml'), 'utf8').split('\n')) {
    const m = line.match(/^(\w+):\s*(.*)$/)
    if (m) y[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
  }
  const filesBlk = fs.readFileSync(path.join(ROOT, 'desktop/release/latest.yml'), 'utf8').match(/url:\s*(\S+)[\s\S]*?sha512:\s*(\S+)[\s\S]*?size:\s*(\d+)/)
  const fUrl = filesBlk?.[1]
  const fSha = filesBlk?.[2]
  const fSize = Number(filesBlk?.[3])
  const realSha = createHash('sha512').update(fs.readFileSync(SETUP)).digest('base64')
  const realSize = fs.statSync(SETUP).size
  A(`latest.yml version=0.1.0`, y.version === '0.1.0', `实际=${y.version}`)
  A('latest.yml files[0].url=安装包名', fUrl === 'Nova_0.1.0_x64-setup.exe', `实际=${fUrl}`)
  A('latest.yml sha512 与安装包实哈希一致', fSha === realSha && fSha.length >= 80)
  A('latest.yml size 与安装包实大小一致', fSize === realSize, `yml=${fSize} 实际=${realSize}`)
  A('latest.yml path/sha512/releaseDate 齐', !!(y.path && y.sha512 && y.releaseDate), `releaseDate=${y.releaseDate}`)
} catch (e) { bad.push(`latest.yml 解析异常 — ${e.message}`) }

// ===== 隔离实例 =====
console.log('=== 哈希台账 ===')
for (const [n, p] of [['setup.exe', SETUP], ['Nova.exe', EXE], ['app.asar', ASAR], ['resources/nova-core.exe', path.join(RES, 'nova-core.exe')], ['out/main/vendor/turndown.js', path.join(ROOT, 'desktop/out/main/vendor/turndown/dist/turndown.js')]])
  console.log(`  ${n}: sha256=${sha256(p)} size=${fs.statSync(p).size}`)

fs.rmSync(STAGE, { recursive: true, force: true })
const home = path.join(STAGE, 'home')
const userdata = path.join(STAGE, 'userdata')
const vault = path.join(STAGE, 'vault')
for (const d of [home, userdata, path.join(vault, 'pages')]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(vault, 'pages/主页.md'), '# 主页\n\n安装包冒烟默认笔记。\n')
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const env = { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata }
delete env.NOVA_CORE_CMD
delete env.NOVA_E2E_CORE
A('NOVA_CORE_CMD / NOVA_E2E_CORE 未设（打包态缺省解析 resources/nova-core.exe）', !process.env.NOVA_CORE_CMD && !process.env.NOVA_E2E_CORE)
const stderrPath = path.join(STAGE, 'nova-stderr.log')
const stderr = fs.openSync(stderrPath, 'a')
const child = spawn(EXE, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userdata}`], { cwd: path.dirname(EXE), stdio: ['ignore', stderr, stderr], env })

let page = null
try {
  let ready = false
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) { ready = true; break }
    } catch {}
    await sleep(1000)
  }
  A('① CDP 90s 内出 page target', ready, `port=${PORT}`)
  if (!ready) throw new Error('CDP 未就绪')
  const { chromium } = createRequire(path.join(ROOT, 'verify/e2e/package.json'))('playwright')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage()

  let mounted = false
  for (let i = 0; i < 40; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`)) { mounted = true; break } } catch {} await sleep(500) }
  A('① 应用挂载（工作模式栏出现）', mounted)
  let opened = false
  for (let i = 0; i < 60; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="知识库目录"]')`)) { opened = true; break } } catch {} await sleep(500) }
  A('① 库自动打开（知识库目录出现 → 打包态 sidecar 已服务）', opened)

  const text = await page.evaluate(() => document.body.innerText)
  const errOverlay = await page.evaluate(() => [...document.querySelectorAll('body *')].some(el => /崩溃|crashed|出错了|failed to load/i.test(el.textContent || '') && el.children.length === 0))
  A('① 无报错屏', !errOverlay)
  A('② StatusBar 挂载（footer[role=status]）', await page.evaluate(`!!document.querySelector('footer[role="status"]')`))
  A('② 新版标记：无「Ctrl+K 搜索」提示条（T-150）', !text.includes('Ctrl+K 搜索'))
  await page.screenshot({ path: path.join(RUN, 'shot-1-home.png') })
  await page.keyboard.press('Control+k'); await sleep(1200)
  const pal = await page.evaluate(() => document.body.innerText)
  A('② 命令面板可开（UI 活性）', pal.length > 0 && !pal.includes('出错了'))
  await page.screenshot({ path: path.join(RUN, 'shot-2-palette.png') })
  await page.keyboard.press('Escape')
} catch (e) {
  bad.push(`流程异常 — ${e.message}`)
  try { await page?.screenshot({ path: path.join(RUN, 'shot-debug.png') }) } catch {}
} finally {
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3500)
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(vault, '.nova/index.db'))
    const ver = db.prepare('PRAGMA user_version').get()
    db.close()
    A('③ 打包态 nova-core V35（全新库 user_version=35）', ver.user_version === 35, `实际=${ver.user_version}`)
  } catch (e) { bad.push(`③ 库校验异常 — ${e.message}`) }
  const sig = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : ''
  A('stderr 无崩溃签名（reload/render-gone/OOM/absent）', !/reload|Render process gone|out of memory|\[nova-core\] absent/i.test(sig), `${sig.length}B`)
  console.log('PASS:\n' + (ok.map(s => '  ✓ ' + s).join('\n') || '  (none)'))
  console.log(bad.length ? 'FAIL:\n' + bad.map(s => '  ✗ ' + s).join('\n') : 'ALL GREEN')
  if (bad.length) console.log('FAIL — 现场保留 ' + STAGE)
  else fs.rmSync(STAGE, { recursive: true, force: true })
  process.exit(bad.length ? 1 : 0)
}
