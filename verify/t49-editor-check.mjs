// T-49 TOC/脚注 + T-42 对话框内实时预览 渲染实测：
//   ① [toc] 段落渲染为目录块（条目点击跳标题、光标入段回原文编辑态、序列化保留 [toc]）
//   ② 脚注 [^1] 正文角标 + 底部定义列表（角标点击光标落进定义、序列化保留 [^label] 语法）
//   ③ 对话框内实时预览：默认关 → 设置开启 → 链接/图片对话框输入地址下方出预览（防抖 300ms）→ 关闭即消失
// 前置：主 checkout 的 desktop/out 与 electron（只读复用，本批禁触 desktop 壳）+ D:/navo-target-qa/debug/nova-core.exe。
// 运行：node verify/t49-editor-check.mjs   （vite 用 :1421，:1420 常被并行会话占用）
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const mainDesktop = 'D:/Projects/2070/nova/desktop' // 只读复用主 checkout 的壳构建产物（out/ + electron.exe）
const realCore = 'D:/navo-target-t49-1212/debug/nova-core.exe' // 本批重编的 core（含 editor_dialog_preview 字段；常驻 QA exe 是旧字段集，set_settings 回包会剥掉新字段）
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-t49-home-'))
const vault = path.join(home, 'sample-library')
mkdirSync(vault, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const step = (name) => console.log(`[step] ${name} ${new Date().toISOString().slice(11, 19)}`)
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : ` — ${extra}`}`)
}
const shot = async (win, name) => {
  try {
    await win.screenshot({ path: path.join(shots, `t49-${name}.png`) })
  } catch {}
}
const isWin = process.platform === 'win32'
const sh = (command, opts = {}) => spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'inherit'], ...opts })
const killTree = (child) => {
  if (!child.pid || child.exitCode !== null) return
  if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
}
const waitPort = async (port, timeoutMs = 40_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`http://localhost:${port}/`)
      return true
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  return false
}

console.log('[t49] 启动 app 前端 vite（:1421）...')
// 上次崩溃残留的本脚本 vite 会占住 1421（taskkill 在 process.exit 竞态下可能没跑完）：先清场
try {
  const { execSync } = await import('node:child_process')
  const out = execSync('netstat -ano | findstr ":1421 .*LISTENING"', { shell: 'powershell.exe' }).toString()
  const pid = out.trim().split(/\s+/).at(-1)
  if (pid && /^\d+$/.test(pid)) {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' })
    console.log(`[t49] 清掉残留 vite pid=${pid}`)
  }
} catch {}
const vite = sh(`pnpm --dir "${path.join(repo, 'app')}" exec vite --port 1421 --strictPort`)
if (!(await waitPort(1421))) {
  killTree(vite)
  console.error('vite 未就绪，退出')
  process.exit(1)
}

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-t49-ud-')), path.join(mainDesktop, 'out', 'main', 'index.js')],
  cwd: mainDesktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home, ELECTRON_RENDERER_URL: 'http://localhost:1421' },
  executablePath: path.join(mainDesktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
win.setDefaultTimeout(12_000)
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })

// 预置设置（默认：对话框内实时预览 = 关，步骤里从设置 UI 打开）
writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ active_profile_id: 'qa', ai_profiles: [{ id: 'qa', name: 'QA', base_url: 'http://127.0.0.1:9', chat_model: 'qa-model', embed_model: 'qa-embed' }] }))

step('boot')
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3500)

// 靶笔记（载入示例库会整目录复制覆盖 vault：载入后写入，靠库监视器入树）
writeFileSync(
  path.join(vault, 'TOC 演示.md'),
  [
    '# 入门指南',
    '',
    '[toc]',
    '',
    '## 背景',
    '',
    '这里是背景内容，用来验证 TOC 条目可以跳转。',
    '',
    '### 设计目标',
    '',
    '设计目标写在这里。',
    '',
    '## 使用方法',
    '',
    '按下面的步骤使用即可。',
    '',
    '## 常见问题',
    '',
    '常见问题放在这里。',
    '',
  ].join('\n'),
)
writeFileSync(
  path.join(vault, '脚注演示.md'),
  [
    '正文里有脚注语法[^1]和命名脚注[^note]两处引用。',
    '',
    '[^1]: 这是第一个脚注的内容。',
    '[^note]: 命名脚注的内容也在这里。',
    '',
  ].join('\n'),
)
writeFileSync(
  path.join(vault, '对话框预览演示.md'),
  [
    '# 链接与图片预览',
    '',
    '访问 [Nova 官网](https://example.com/nova) 了解更多。',
    '',
    '![]()',
    '',
    '正文到此结束。',
    '',
  ].join('\n'),
)
for (const p of ['TOC 演示.md', '脚注演示.md', '对话框预览演示.md']) {
  await win.waitForSelector(`[data-row][data-path="${p}"]`, { timeout: 20_000 })
}
// 过板卡（三分钟上手）不挡断言
await win.getByRole('button', { name: '跳过' }).click({ timeout: 5000 }).catch(() => {})
const openNote = async (p) => {
  await win.locator(`[data-row][data-path="${p}"] [role="treeitem"]`).first().click({ timeout: 10_000 })
  await sleep(700)
}

// ---------- ① TOC ----------
step('toc-open')
await openNote('TOC 演示.md')
const tocNav = win.locator('.ProseMirror .nova-toc')
report('[toc] 段落渲染为目录块', await tocNav.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false))
const itemCount = await win.locator('.ProseMirror .nova-toc-item').count()
report('目录条目齐全（5 个标题）', itemCount === 5, `count=${itemCount}`)
const tocRaw = await win.locator('.ProseMirror p', { hasText: '[toc]' }).count()
report('[toc] 原文段在文档中保留（源码仍是事实来源）', tocRaw === 1, `para count=${tocRaw}`)
await shot(win, '1-toc')

step('toc-jump')
// 条目点击跳标题：记录 h3 视口位置 → 点「设计目标」→ h3 进视口
const h3Before = await win.locator('.ProseMirror h3').first().boundingBox()
await win.locator('.nova-toc-item', { hasText: '设计目标' }).click()
await sleep(600)
const h3After = await win.locator('.ProseMirror h3').first().boundingBox()
const jumped = h3Before && h3After && Math.abs((h3After.y ?? 0) - (h3Before.y ?? 0)) > 40
report('条目点击跳到对应标题（视口滚动到位）', Boolean(jumped), JSON.stringify({ h3Before: h3Before?.y, h3After: h3After?.y }))
await shot(win, '2-toc-jump')

step('toc-edit-state')
// 光标落进 [toc] 段 = 编辑态：目录退场显示原文；移开即恢复。
// [toc] 段标记被装饰隐藏（min-height 保住行框，但 Playwright 可见性判定仍不过）：按坐标直接点
const tocPara = win.locator('.ProseMirror p', { hasText: '[toc]' })
// 跳转滚动后 [toc] 段可能出视口（boundingBox 不自动滚动）：先拉回视口再按坐标点
await tocPara.evaluate((el) => el.scrollIntoView({ block: 'center' }))
await sleep(300)
const tocBox = await tocPara.boundingBox()
if (tocBox) await win.mouse.click(tocBox.x + 80, tocBox.y + tocBox.height / 2)
await sleep(400)
report('光标入段显示 [toc] 原文（目录退场）', (await tocNav.count()) === 0)
await shot(win, '3-toc-edit-state')
await win.locator('.ProseMirror h2', { hasText: '背景' }).click()
report('光标移开目录恢复', (await tocNav.count()) === 1)

step('toc-roundtrip')
// 序列化保留 [toc]：加字符触发落盘 → 切走 → 读盘验证
await win.locator('.ProseMirror p', { hasText: '这里是背景内容' }).click()
await win.keyboard.type('存证')
await sleep(900)
await openNote('脚注演示.md')
await sleep(400)
const tocOnDisk = readFileSync(path.join(vault, 'TOC 演示.md'), 'utf8')
report('序列化保留 [toc] 与标题语法', tocOnDisk.includes('[toc]') && tocOnDisk.includes('## 背景'), tocOnDisk.slice(0, 80))

// ---------- ② 脚注 ----------
step('footnote-open')
const sups = win.locator('.ProseMirror sup[data-type="footnote_reference"]')
report('正文角标渲染（2 处引用）', (await sups.count()) === 2, `count=${await sups.count()}`)
const defs = win.locator('.ProseMirror dl[data-type="footnote_definition"]')
report('底部定义列表渲染（2 条定义）', (await defs.count()) === 2, `count=${await defs.count()}`)
const defText = (await defs.first().textContent().catch(() => '')) ?? ''
report('定义内容可见', defText.includes('这是第一个脚注的内容'), defText.slice(0, 40))
await shot(win, '4-footnote')

step('footnote-jump')
// 角标点击光标落到定义内（短文档全部可见无滚动位移，按 PM 同步的 DOM 选区断言）
await sups.first().click()
await sleep(600)
const selInside = await win.evaluate(() => {
  const n = window.getSelection()?.anchorNode
  return Boolean(n && n.parentElement?.closest?.('dl[data-type="footnote_definition"]'))
})
report('角标点击光标落到底部定义内', selInside)
await shot(win, '5-footnote-jump')

step('footnote-roundtrip')
await win.locator('.ProseMirror p', { hasText: '正文里有脚注语法' }).click()
await win.keyboard.type('存证')
await sleep(900)
await openNote('TOC 演示.md')
await sleep(400)
const fnOnDisk = readFileSync(path.join(vault, '脚注演示.md'), 'utf8')
report(
  '序列化保留 [^1] / [^note] 定义与引用',
  fnOnDisk.includes('[^1]: 这是第一个脚注的内容') && fnOnDisk.includes('[^note]: 命名脚注') && fnOnDisk.includes('语法[^1]和命名脚注'),
  fnOnDisk.slice(0, 80),
)

// ---------- ③ 对话框内实时预览 ----------
step('preview-off')
await openNote('对话框预览演示.md')
const linkInput = win.locator('.milkdown-link-edit input.input-area')
const previewBox = win.locator('.nova-dialog-preview')
const openLinkEdit = async () => {
  // 先把虚拟鼠标挪开：上次悬停后鼠标可能仍在链接/气泡原位，不挪开就没有 mouseenter，气泡不弹出
  await win.locator('.ProseMirror h1').hover().catch(() => {})
  await sleep(300)
  await win.locator('.ProseMirror a', { hasText: 'Nova 官网' }).hover()
  await sleep(400)
  await win.locator('.milkdown-link-preview').hover()
  await sleep(300)
  await win.locator('.milkdown-link-preview .link-edit-button').first().click()
  await linkInput.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {})
}

// 默认关：悬停链接 → 编辑 → 输入地址 → 不出预览
await openLinkEdit()
report('链接编辑对话框打开', await linkInput.isVisible().catch(() => false))
await linkInput.fill('https://example.com/changed-url')
await sleep(600)
report('默认关：输入地址不出预览', (await previewBox.count()) === 0)
await win.keyboard.press('Escape')
await sleep(300)

const openSettings = async () => {
  await win.locator('[aria-label="设置（Ctrl+,）"]').click()
  await win.locator('[aria-label="设置分组"]').waitFor({ state: 'visible', timeout: 6_000 })
  await win.evaluate(() => [...document.querySelectorAll('[aria-label="设置分组"] button')].find((b) => (b.textContent ?? '').trim() === '编辑器')?.click())
  await sleep(400)
}
const closeSettings = async () => {
  await win.evaluate(() => document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click())
  await sleep(400)
}
const setDialogPreview = async (on) => {
  return win.evaluate((want) => {
    const p = [...document.querySelectorAll('[role="dialog"] p')].find((el) => el.textContent?.trim() === '对话框内实时预览')
    const box = p?.closest('.border-b')?.querySelector('input[type="checkbox"]')
    if (!box) return null
    if (box.checked !== want) box.click()
    return box.checked
  }, on)
}

step('setting-on')
// 设置 → 编辑器 → 打开开关（设置行 label 与控件无 for 关联，沿 E2E 既有 evaluate 口径操作）
await openSettings()
const toggleSeen = await win.evaluate(() => Boolean([...document.querySelectorAll('[role="dialog"] p')].find((el) => el.textContent?.trim() === '对话框内实时预览')))
report('设置-编辑器出现「对话框内实时预览」开关', toggleSeen)
const turnedOn = await setDialogPreview(true)
report('开关打开写回设置', turnedOn === true, `checked=${turnedOn}`)
await shot(win, '6-setting-on')
await closeSettings()


step('link-preview')
try {
// 开启后：链接对话框实时预览（防抖 300ms 后出现）。设置弹窗开合后悬停气泡不稳定，
// 直接对气泡里的「编辑」钮派发 click（DOM 里存在，无视隐藏态）；兜底再走一次真悬停
await win.evaluate(() => document.querySelector('.milkdown-link-preview .link-edit-button')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
await sleep(400)
await linkInput.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {})
if (!(await linkInput.isVisible().catch(() => false))) {
  await win.locator('.ProseMirror a', { hasText: 'Nova 官网' }).hover()
  await sleep(400)
  await win.locator('.milkdown-link-preview .link-edit-button').first().click()
  await linkInput.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => {})
}
await linkInput.fill('https://example.com/live-preview')
await previewBox.waitFor({ state: 'visible', timeout: 4_000 }).catch(() => {})
const linkPreviewText = (await previewBox.textContent().catch(() => '')) ?? ''
report('开启后链接对话框输入即出预览', await previewBox.isVisible().catch(() => false), linkPreviewText)
report('预览渲染目标地址', linkPreviewText.includes('example.com/live-preview'), linkPreviewText)
await shot(win, '7-link-preview')
await win.keyboard.press('Escape')
await sleep(300)
} catch (e) {
  report('开启后链接对话框输入即出预览', false, String(e).slice(0, 80))
}

step('image-preview')
// 图片对话框实时预览（data: 地址全环境可加载）
const imgInput = win.locator('.milkdown-image-block input.link-input-area')
report('空图片块的上传对话框在文档内打开', await imgInput.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false))
const dataUri =
  'data:image/svg+xml;base64,' +
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48"><rect width="120" height="48" rx="6" fill="#4c66c9"/><text x="60" y="30" font-size="14" fill="#fff" text-anchor="middle">preview</text></svg>').toString('base64')
await imgInput.click()
await imgInput.fill(dataUri)
const imgPreview = win.locator('.nova-dialog-preview img.nova-dialog-preview-img')
report('图片对话框输入地址即出图片预览', await imgPreview.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true).catch(() => false))
const crepePreviewHidden = await win.evaluate(() => {
  const el = document.querySelector('.image-edit.nova-preview-on .image-preview')
  return !el || getComputedStyle(el).display === 'none'
})
report('预览接管期间 Crepe 自带图预览已隐藏', crepePreviewHidden)
await shot(win, '8-image-preview')

step('preview-off-again')
// 关闭开关：预览即刻退场
await openSettings()
const turnedOff = await setDialogPreview(false)
report('开关关闭写回设置', turnedOff === false, `checked=${turnedOff}`)
await closeSettings()
await imgInput.click()
await imgInput.fill('https://example.com/again.png')
await sleep(600)
report('关闭开关后不再出预览', (await previewBox.count()) === 0)
await shot(win, '9-preview-off')

await app.close()
killTree(vite)
const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(results.every(Boolean) ? 0 : 1)

// vite 是 shell:true 的子进程：无论从哪条路径退出都收掉，不留占 1421 端口的孤儿
process.on('exit', () => killTree(vite))
