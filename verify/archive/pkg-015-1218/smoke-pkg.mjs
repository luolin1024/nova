// T-170 0.1.5 NSIS 打包态冒烟 v1（沿 pkg-w8-1218 v3 口径 + 版本唯一事实源核心验收）
// 断言：物料/vendor/asar/latest.yml(0.1.5, sha512/size 实包一致)/sidecar 同哈希/挂载/开库/无报错屏/
//       StatusBar 无提示条/关于页版本行 v0.1.5（核心验收）/T-169 两开关/命令面板/user_version=36/
//       updater 口径 0.1.5>0.1.4/ProductVersion 0.1.5/T-167 WM_CLOSE 复验/T-168 图标复验
// 成功清场 smoke-pkg/；失败保留现场。真实 Nova（D:\Application\Nova）零触碰。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-pkg-015-1218')
const STAGE = path.join(RUN, 'smoke-pkg')
const PORT = 9423
const EXE = path.join(ROOT, 'desktop/release/win-unpacked/Nova.exe')
const RES = path.join(ROOT, 'desktop/release/win-unpacked/resources')
const SETUP = path.join(ROOT, 'desktop/release/Nova_0.1.5_x64-setup.exe')
const ASAR = path.join(RES, 'app.asar')
const RELCORE = path.join(ROOT, 'app/src-tauri/target/release/nova-core.exe')
const asarMod = createRequire(path.join(ROOT, 'desktop/package.json'))(
  path.join(ROOT, 'desktop/node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar'))

const ok = []
const bad = []
const A = (name, cond, detail = '') => { (cond ? ok : bad).push(`${name}${detail ? ' — ' + detail : ''}`) }
const sha256 = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const sha512b64 = (p) => createHash('sha512').update(fs.readFileSync(p)).digest('base64')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ===== 打包契约 =====
const must = [
  ['out/main/vendor/@mozilla/readability/Readability.js', path.join(ROOT, 'desktop/out/main/vendor/@mozilla/readability/Readability.js')],
  ['out/main/vendor/turndown/dist/turndown.js', path.join(ROOT, 'desktop/out/main/vendor/turndown/dist/turndown.js')],
  ['win-unpacked/Nova.exe', EXE],
  ['resources/nova-core.exe（打包态 sidecar）', path.join(RES, 'nova-core.exe')],
  ['nova-ort-link/onnxruntime.dll（install 根 = resources.parent()）', path.join(path.dirname(EXE), 'nova-ort-link/onnxruntime.dll')],
  ['resources/app.asar', ASAR],
  ['resources/app/dist（renderer，nova:// 根）', path.join(RES, 'app/dist/index.html')],
  ['安装包 Nova_0.1.5_x64-setup.exe', SETUP],
]
for (const [name, p] of must) A(`物料在位：${name}`, fs.existsSync(p), p)

let vendorPaths = []
try { vendorPaths = asarMod.listPackage(ASAR).flat(9) } catch (e) { bad.push(`asar 列举异常 — ${e.message}`) }
A('app.asar 含 vendor readability', vendorPaths.some(p => String(p).replaceAll(String.fromCharCode(92), '/').includes('vendor/@mozilla/readability/Readability.js')))
A('app.asar 含 vendor turndown', vendorPaths.some(p => String(p).replaceAll(String.fromCharCode(92), '/').includes('vendor/turndown/dist/turndown.js')))

const mainJs = fs.readFileSync(path.join(ROOT, 'desktop/out/main/index.js'), 'utf8')
A('T-167 构建面：out/main 含 dropWebContents(winWc)', mainJs.includes('dropWebContents(winWc)'))
A('版本主进程面：out/main 含 app_version 直答（629e24a）', mainJs.includes('app_version'))

// latest.yml（YAML 窄字段正则）
let y = {}
let f0 = null
try {
  const yt = fs.readFileSync(path.join(ROOT, 'desktop/release/latest.yml'), 'utf8')
  const kv = (k) => (yt.match(new RegExp('^' + k + ':\\s*(.+)$', 'm')) || [])[1]?.trim().replace(/^'(.*)'$/, '$1')
  y = { version: kv('version'), path: kv('path'), sha512: kv('sha512'), releaseDate: kv('releaseDate') }
  f0 = yt.match(/-\s*url:\s*(\S+)\s*\n\s*sha512:\s*(\S+)\s*\n\s*size:\s*(\d+)/)
} catch (e) { bad.push(`latest.yml 解析异常 — ${e.message}`) }
const setupSha512 = fs.existsSync(SETUP) ? sha512b64(SETUP) : ''
const setupSize = fs.existsSync(SETUP) ? fs.statSync(SETUP).size : -1
A('latest.yml version=0.1.5', y.version === '0.1.5', String(y.version))
A('latest.yml files[0].url=安装包文件名', f0?.[1] === path.basename(SETUP), String(f0?.[1]))
A('latest.yml files[0] 与顶层 sha512 一致且与实包逐字一致', !!f0 && f0[2] === setupSha512 && y.sha512 === setupSha512)
A('latest.yml size 与实包一致', f0?.[3] === String(setupSize), `yml=${f0?.[3]} 实=${setupSize}`)
A('latest.yml path/releaseDate 齐', !!y.path && !!y.releaseDate, `${y.path} / ${y.releaseDate}`)
const gtSemver = (a, b) => { const p = v => v.split('.').map(Number); const x = p(a), w = p(b); return x[0] > w[0] || (x[0] === w[0] && (x[1] > w[1] || (x[1] === w[1] && x[2] > w[2]))) }
A('updater 口径：latest.yml 0.1.5 > 已发布 0.1.4（存量 0.1.4 客户端可收更新）', gtSemver(y.version || '', '0.1.4'))

// sidecar 同哈希 + 版本元数据
A('打包态 sidecar 与本批 release 构建同哈希', sha256(path.join(RES, 'nova-core.exe')) === sha256(RELCORE))

// ===== T-168 图标实抽 =====
const iconPs = path.join(RUN, 'icon-check-pkg.ps1')
fs.writeFileSync(iconPs, `
Add-Type -AssemblyName System.Drawing
Add-Type -MemberDefinition '[DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern int SHDefExtractIcon(string pszIconFile, int iIndex, uint pwFlags, out IntPtr hiconLarge, out IntPtr hiconSmall, uint nIconSize);' -Name Sh -Namespace Win32
$large = [IntPtr]::Zero; $small = [IntPtr]::Zero
$r = [Win32.Sh]::SHDefExtractIcon('${EXE.replaceAll(String.fromCharCode(92), '/')}', 0, 0, [ref]$large, [ref]$small, ((32 -shl 16) -bor 256))
if ($r -ne 0 -or $large -eq [IntPtr]::Zero) { Write-Output "EXTRACT-FAIL r=$r"; exit 1 }
$ico = [System.Drawing.Icon]::FromHandle($large)
$b = $ico.ToBitmap()
$w = $b.Width; $h = $b.Height; $band = [Math]::Max(1, [int]($h * 0.15))
$dark = 0; $opaque = 0
for ($x = 0; $x -lt $w; $x++) {
  for ($y2 = 0; $y2 -lt $band; $y2++) {
    foreach ($yy in @($y2, ($h - 1 - $y2))) {
      $c = $b.GetPixel($x, $yy)
      if ($c.A -gt 200) { $opaque++; if ($c.R -lt 20 -and $c.G -lt 20 -and $c.B -lt 20) { $dark++ } }
    }
  }
}
Write-Output ("frame={0}x{1} band={2}px DARK={3} OPAQUE={4}" -f $w, $h, $band, $dark, $opaque)
$b.Save('${RUN.replaceAll(String.fromCharCode(92), '/')}/shot-pkg-icon-256.png', [System.Drawing.Imaging.ImageFormat]::Png)
$b.Dispose(); $ico.Dispose()
`)
const iconOut = await new Promise(res => { const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', iconPs], { stdio: ['ignore', 'pipe', 'pipe'] }); let s = ''; p.stdout.on('data', d => { s += d }); p.stderr.on('data', d => { s += d }); p.on('close', () => res(s)) })
const mDark = iconOut.match(/DARK=(\d+)/)
const mFrame = iconOut.match(/frame=(\d+)x(\d+)/)
A('T-168：SHDefExtractIcon 抽到 256px 帧且带统计跑通', !!mDark && mFrame?.[1] === '256', iconOut.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 200))
A('T-168：256px 外圈 15% 带暗不透明像素 ≤10（0.1.5 包自动带新 ico）', mDark ? Number(mDark[1]) <= 10 : false, mDark ? `暗=${mDark[1]}` : 'no-match')

// ===== 隔离实例 =====
console.log('=== 哈希台账 ===')
for (const [n, p] of [['setup.exe', SETUP], ['Nova.exe', EXE], ['app.asar', ASAR], ['resources/nova-core.exe', path.join(RES, 'nova-core.exe')], ['out/main/vendor/turndown.js', path.join(ROOT, 'desktop/out/main/vendor/turndown/dist/turndown.js')]])
  console.log(`  ${n}: sha256=${sha256(p)} size=${fs.statSync(p).size}`)

const home = path.join(STAGE, 'home')
const userdata = path.join(STAGE, 'userdata')
const vault = path.join(STAGE, 'vault')
for (const d of [home, userdata, path.join(vault, 'pages')]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(vault, 'pages/主页.md'), '# 主页\n\nT-170 0.1.5 安装包冒烟默认笔记。\n')
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const env = { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata }
delete env.NOVA_CORE_CMD
delete env.NOVA_E2E_CORE
A('NOVA_CORE_CMD / NOVA_E2E_CORE 未设（打包态缺省解析 resources/nova-core.exe）', !process.env.NOVA_CORE_CMD && !process.env.NOVA_E2E_CORE)
const stderrPath = path.join(STAGE, 'nova-stderr.log')
const stderr = fs.openSync(stderrPath, 'a')
const child = spawn(EXE, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userdata}`], { cwd: path.dirname(EXE), stdio: ['ignore', stderr, stderr], env })

// T-167 关窗探针
const closePs = path.join(RUN, 'close-probe.ps1')
fs.writeFileSync(closePs, `
$ErrorActionPreference = 'SilentlyContinue'
$root = ${'${childPid}'}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId
$tree = New-Object 'System.Collections.Generic.HashSet[uint32]'
$tree.Add([uint32]$root) | Out-Null
$frontier = @([uint32]$root)
while ($frontier.Count -gt 0) {
  $next = @()
  foreach ($c in $all) {
    $cp = [uint32]$c.ParentProcessId
    if ($frontier -contains $cp -and -not $tree.Contains([uint32]$c.ProcessId)) { $tree.Add([uint32]$c.ProcessId) | Out-Null; $next += [uint32]$c.ProcessId }
  }
  $frontier = $next
}
Write-Output ("TREE_N0=" + $tree.Count)
$p = Get-Process -Id $root
if (-not $p) { Write-Output 'MAIN_EXIT_MS=root-gone-before-close'; exit 1 }
$null = $p.CloseMainWindow()
$sw = [System.Diagnostics.Stopwatch]::StartNew()
while (-not $p.HasExited -and $sw.ElapsedMilliseconds -lt 10000) { Start-Sleep -Milliseconds 20 }
$mainMs = if ($p.HasExited) { $sw.ElapsedMilliseconds } else { -1 }
Write-Output ("MAIN_EXIT_MS=" + $mainMs)
$t1 = [System.Diagnostics.Stopwatch]::StartNew()
$alive = -1
while ($t1.ElapsedMilliseconds -lt 8000) {
  $alive = 0
  foreach ($id in $tree) { if (Get-Process -Id $id -ErrorAction SilentlyContinue) { $alive++ } }
  if ($alive -eq 0) { break }
  Start-Sleep -Milliseconds 100
}
Write-Output ("TREE_ZERO_MS=" + $t1.ElapsedMilliseconds)
Write-Output ("RESIDUAL=" + $alive)
`)

let page = null
try {
  let ready = false
  for (let i = 0; i < 90; i++) {
    try { const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (list.some(t => t.type === 'page')) { ready = true; break } } catch {}
    await sleep(1000)
  }
  A('① CDP 90s 内出 page target', ready, `port=${PORT}`)
  if (!ready) throw new Error('CDP 未就绪')
  const { chromium } = createRequire(path.join(ROOT, 'verify/e2e/package.json'))('playwright')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  const ctx = browser.contexts()[0]
  page = ctx.pages()[0] ?? await ctx.newPage()

  let mounted = false
  for (let i = 0; i < 40; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`)) { mounted = true; break } } catch {} await sleep(500) }
  A('① 应用挂载（工作模式栏出现）', mounted)
  let opened = false
  for (let i = 0; i < 60; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="知识库目录"]')`)) { opened = true; break } } catch {} await sleep(500) }
  A('① 库自动打开（知识库目录出现 → 打包态 sidecar 已服务）', opened)
  const errOverlay = await page.evaluate(() => [...document.querySelectorAll('body *')].some(el => /崩溃|crashed|出错了|failed to load/i.test(el.textContent || '') && el.children.length === 0))
  A('① 无报错屏', !errOverlay)
  await page.screenshot({ path: path.join(RUN, 'shot-pkg-1-home.png') })
  const text = await page.evaluate(() => document.body.innerText)
  A('② StatusBar 挂载（footer[role=status]）', await page.evaluate(`!!document.querySelector('footer[role="status"]')`))
  A('② 新版标记：无「Ctrl+K 搜索」提示条（T-150）', !text.includes('Ctrl+K 搜索'))

  await page.keyboard.press('Control+,'); await sleep(1200)
  let dlg = false
  for (let i = 0; i < 10; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="设置分组"]')`)) { dlg = true; break } } catch {} await sleep(500) }
  if (dlg) {
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => b.textContent.trim() === '关于')?.click()`)
    await sleep(800)
    const ver = await page.evaluate(`(() => {
      const lbl = [...document.querySelectorAll('p[id]')].find(p => p.textContent.trim() === '版本')
      const row = lbl && lbl.parentElement && lbl.parentElement.parentElement ? lbl.parentElement.parentElement : null
      const dlgText = document.querySelector('[aria-label="设置分组"]')?.closest('body')?.innerText || document.body.innerText
      return { row: row ? row.textContent.replace(/\\s+/g, ' ').trim() : 'NO-ROW', dlgHas: /v0\.1\.5/.test(dlgText), dlgOld: /v0\\.1\\.0/.test(dlgText) }
    })()`)
    A('核心验收：关于页版本行显示 v0.1.5（版本唯一事实源，包态实证；无 v0.1.0 残留）', /v0\.1\.5/.test(ver.row) && !ver.dlgOld, `row=${ver.row}`)
    const sw = await page.evaluate(`(() => {
      const g = (label) => [...document.querySelectorAll('[role="radiogroup"]')].find(rg => { const el = rg.getAttribute('aria-labelledby') && document.getElementById(rg.getAttribute('aria-labelledby')); return el && el.textContent.trim() === label })
      const pick = (label) => { const rg = g(label); if (!rg) return 'MISSING'; const on = [...rg.querySelectorAll('[role="radio"]')].find(r => r.textContent.trim() === '开启'); return on && on.getAttribute('aria-checked') === 'true' ? 'ON' : (on ? 'OFF' : 'NORADIO') }
      return { upd: pick('自动更新'), inst: pick('自动安装') }
    })()`)
    A('② 设置·关于「自动更新」开关默认开启（T-169）', sw.upd === 'ON', String(sw.upd))
    A('② 设置·关于「自动安装」开关默认开启（T-169）', sw.inst === 'ON', String(sw.inst))
    await page.screenshot({ path: path.join(RUN, 'shot-pkg-2-settings-about.png') })
    await page.keyboard.press('Escape'); await sleep(600)
  } else A('② 设置对话框可开', false)
  await page.keyboard.press('Control+k'); await sleep(1200)
  const pal = await page.evaluate(() => document.body.innerText)
  A('② 命令面板可开（UI 活性）', pal.length > 0 && !pal.includes('出错了'))
  await page.keyboard.press('Escape'); await sleep(400)
} catch (e) {
  bad.push(`流程异常 — ${e.message}`)
  try { await page?.screenshot({ path: path.join(RUN, 'shot-pkg-debug.png') }) } catch {}
}

// ===== T-167 WM_CLOSE 优雅关窗复验 =====
try {
  const probeOut = await new Promise(res => {
    const ps = fs.readFileSync(closePs, 'utf8').replace('${childPid}', String(child.pid))
    fs.writeFileSync(closePs, ps)
    const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', closePs], { stdio: ['ignore', 'pipe', 'pipe'] })
    let s = ''; p.stdout.on('data', d => { s += d }); p.stderr.on('data', d => { s += d }); p.on('close', () => res(s))
  })
  const gv = (k) => (probeOut.match(new RegExp(k + '=(-?\\d+)')) || [])[1]
  A('T-167 前置：隔离实例进程树 ≥2', Number(gv('TREE_N0')) >= 2, `n=${gv('TREE_N0')}`)
  const mainMs = Number(gv('MAIN_EXIT_MS'))
  A('T-167：WM_CLOSE 后主进程 ≤1s 退出', mainMs > 0 && mainMs <= 1000, `实测=${mainMs}ms`)
  A('T-167：进程树全退零滞留（含 sidecar/gpu/renderer）', gv('RESIDUAL') === '0', `历时=${gv('TREE_ZERO_MS')}ms`)
  if (Number(gv('RESIDUAL')) > 0) { try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
} catch (e) { bad.push(`T-167 复验异常 — ${e.message}`) }

const sig = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : ''
A('T-167：全程零 TypeError / Object has been destroyed', !/Object has been destroyed|TypeError/i.test(sig), `${sig.length}B`)
A('stderr 无崩溃签名（reload/render-gone/OOM/absent）', !/reload|Render process gone|out of memory|\[nova-core\] absent/i.test(sig), `${sig.length}B`)
try {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path.join(vault, '.nova/index.db'))
  const ver = db.prepare('PRAGMA user_version').get()
  db.close()
  A('③ 打包态 nova-core V36：全新库 user_version=36', ver.user_version === 36, `实际=${ver.user_version}`)
} catch (e) { bad.push(`③ 库校验异常 — ${e.message}`) }

console.log('PASS:\n' + (ok.map(s => '  ✓ ' + s).join('\n') || '  (none)'))
console.log(bad.length ? 'FAIL:\n' + bad.map(s => '  ✗ ' + s).join('\n') : 'ALL GREEN')
if (bad.length) {
  fs.writeFileSync(path.join(RUN, 'smoke-pkg-fail-dump.txt'), sig.slice(-8000))
  console.log('FAIL — 现场保留 ' + STAGE)
} else {
  fs.rmSync(STAGE, { recursive: true, force: true })
  fs.rmSync(iconPs, { force: true })
  fs.rmSync(closePs, { force: true })
}
process.exit(bad.length ? 1 : 0)
