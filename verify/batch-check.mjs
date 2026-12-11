// 文件树批量操作·六口径独立实测（CLAUDE.md 规则10 二次验收，实现方声明不作数）
// 口径：1 删除常见问题.md 无「目录读取失败」+树收缩+后续操作  2 Shift+批量删(确认关)
// 3 Shift+批量删(确认开,列 N 项)  4 批量移动  5 选区语义(重置/跨父)  6 回归(单删/移动/Del)
// 运行：node verify/batch-check.mjs
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shots = path.join(repo, '.screenshots')
const realCore = 'D:/navo-target-qa/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const t0 = Date.now()
const log = (m) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`)
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-batch-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const report = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (name) => { try { await win.screenshot({ path: path.join(shots, `batch-${name}.png`) }) } catch {} }

log('launching electron…')
const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-batch-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1600, 1000)
  w.center()
})
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
await win.waitForSelector('[data-row]', { timeout: 30_000 })
await sleep(3500)
log('window ready, sample library loaded')

const makeFiles = async (rels) => {
  log(`makeFiles ${rels.join(',')}`)
  for (const rel of rels) {
    const full = path.join(vault, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, `# t\n\n${rel}\n`)
  }
  await sleep(6500) // watcher 入树
}
const setCfg = async (mode, confirm) => {
  log(`setCfg ${mode} confirm=${confirm}`)
  await win.evaluate(
    ([m, c]) =>
      window.__TAURI_INTERNALS__.invoke('get_settings').then((s) =>
        window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, delete_mode: m, delete_confirm: c } }),
      ),
    [mode, confirm],
  )
  await win.reload()
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await win.waitForSelector('[data-row]', { timeout: 30_000 })
  await sleep(2500)
}
const rowLoc = (rel) => win.locator(`[data-row][data-path="${rel}"] [role="treeitem"]`).first()
const rowGone = async (rel) => (await win.locator(`[data-row][data-path="${rel}"]`).count()) === 0
const alertText = () => win.evaluate(() => document.querySelector('[role="alert"]')?.textContent?.trim() ?? '')
// 展开目录：子行已可见（活动笔记祖先自动展开）就不动；收起态点一次。
// reload 竞态兜底：目录呈展开态但子层被清空不补拉（见报告 N1）时，折叠再展开强制重拉。
const expandDir = async (dir, firstChild) => {
  log(`expandDir ${dir}`)
  const childSel = `[data-row][data-path="${firstChild}"]`
  for (let i = 0; i < 3; i++) {
    if (await win.locator(childSel).first().isVisible().catch(() => false)) return
    const openAttr = await win.locator(`[data-row][data-path="${dir}"]`).first().getAttribute('data-open').catch(() => null)
    if (openAttr === '1') {
      await rowLoc(dir).click({ timeout: 10_000 }) // 折叠
      await sleep(400)
    }
    await rowLoc(dir).click({ timeout: 10_000 }) // 展开 + loadDir
    try {
      await win.waitForSelector(childSel, { timeout: 8000 })
      await sleep(300)
      return
    } catch {}
  }
  const dump = await win.evaluate(() => ({
    openRows: [...document.querySelectorAll('[data-row][data-open="1"]')].map((r) => r.dataset.path),
    rowCount: document.querySelectorAll('[data-row]').length,
    alert: document.querySelector('[role="alert"]')?.textContent?.trim() ?? '',
  }))
  throw new Error(`child ${firstChild} not visible; dump=${JSON.stringify(dump)}`)
}
const menuClick = async (label) => {
  log(`menuClick ${label}`)
  await win.getByRole('menuitem', { name: label }).click({ timeout: 6000 })
  await sleep(700)
}
const dlgText = () =>
  win.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]')
    return dlg ? (dlg.textContent || '').replace(/\s+/g, ' ').slice(0, 200) : ''
  })
const selOf = (rel) =>
  win.locator(`[data-row][data-path="${rel}"] [role="treeitem"]`).first().getAttribute('aria-selected')
const shiftDeleteViaMenu = async (clickRel, shiftRel, menuRel) => {
  await rowLoc(clickRel).click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc(shiftRel).click({ modifiers: ['Shift'], timeout: 10_000 })
  await sleep(400)
  await rowLoc(menuRel).click({ button: 'right', timeout: 10_000 })
  await sleep(500)
}
const confirmDeleteDialog = async (btnLabel) => {
  await win.getByRole('button', { name: btnLabel }).click({ timeout: 6000 })
  await sleep(900)
}
const moveViaDialog = async (targetDir, btnLabel = '移动') => {
  log(`moveViaDialog ${targetDir}`)
  await win.getByRole('radio', { name: targetDir }).click({ timeout: 6000 })
  await sleep(300)
  await shot('move-picked-' + targetDir.replaceAll('/', '-'))
  await win.getByRole('dialog').getByRole('button', { name: btnLabel }).click({ timeout: 6000 })
  await sleep(1200)
}

// ================= 口径1：删除 开始/常见问题.md 无「目录读取失败」+ 树收缩 + 后续操作 =================
try {
  log('== 口径1 ==')
  await setCfg('trash', true)
  await expandDir('开始', '开始/欢迎与导览.md')
  const before = await win.locator('[data-row]').count()
  await rowLoc('开始/常见问题.md').click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc('开始/常见问题.md').click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await menuClick('删除')
  await shot('1-dialog')
  await confirmDeleteDialog('移入回收站')
  const banner1 = await alertText()
  const gone = await rowGone('开始/常见问题.md')
  const trashed = existsSync(path.join(vault, '.trash', '开始', '常见问题.md'))
  const after = await win.locator('[data-row]').count()
  // 后续树操作：展开另一目录 + 再删一篇
  await expandDir('方法', '方法/PARA 组织法.md')
  await rowLoc('开始/怎样用双链读这个库.md').click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc('开始/怎样用双链读这个库.md').click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await menuClick('删除')
  await confirmDeleteDialog('移入回收站')
  const banner2 = await alertText()
  const gone2 = await rowGone('开始/怎样用双链读这个库.md')
  await shot('1-after')
  report(
    '口径1 删常见问题.md：无目录读取失败横幅+行消失+入.trash+树收缩',
    !banner1 && gone && trashed && after === before - 1,
    `banner="${banner1}" gone=${gone} trashed=${trashed} rows ${before}->${after}`,
  )
  report('口径1 后续操作：展开方法目录+再删一篇正常', !banner2 && gone2, `banner="${banner2}" gone2=${gone2}`)
} catch (e) {
  report('口径1', false, String(e).slice(0, 160))
}

// ================= 口径5：选区语义（先建 files/ 供后续口径复用） =================
try {
  log('== 口径5 ==')
  await makeFiles(['files/f1.md', 'files/f2.md', 'files/f3.md', 'files/f4.md'])
  await expandDir('files', 'files/f1.md')
  // 5a 单击锚点 + Shift+点第三篇 = 区间高亮
  await rowLoc('files/f1.md').click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc('files/f3.md').click({ modifiers: ['Shift'], timeout: 10_000 })
  await sleep(400)
  const s = { f1: await selOf('files/f1.md'), f2: await selOf('files/f2.md'), f3: await selOf('files/f3.md'), f4: await selOf('files/f4.md') }
  await shot('5a-interval')
  report('口径5a Shift区间：f1-f3 高亮、f4 不亮', s.f1 === 'true' && s.f2 === 'true' && s.f3 === 'true' && s.f4 !== 'true', JSON.stringify(s))
  // 5b 单击另一行 = 选区重置
  await rowLoc('files/f4.md').click({ timeout: 10_000 })
  await sleep(400)
  const r = { f1: await selOf('files/f1.md'), f2: await selOf('files/f2.md'), f3: await selOf('files/f3.md'), f4: await selOf('files/f4.md') }
  await shot('5b-reset')
  report('口径5b 单击重置：仅 f4 亮', r.f4 === 'true' && r.f1 !== 'true' && r.f2 !== 'true' && r.f3 !== 'true', JSON.stringify(r))
  // 5c 跨父 Shift+点选 = 实测口径记录。注意 f1 在 5a 已打开（活动文件），其 aria-selected=true 是活动态高亮，
  // 判据用「非活动行」：files 其余行与 开始 其余行都不亮、仅点击行亮 = 选区未跨目录串选。
  await rowLoc('files/f1.md').click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc('开始/三分钟体验指南.md').click({ modifiers: ['Shift'], timeout: 10_000 })
  await sleep(400)
  const c = {
    f1: await selOf('files/f1.md'),
    f2: await selOf('files/f2.md'),
    f3: await selOf('files/f3.md'),
    f4: await selOf('files/f4.md'),
    san: await selOf('开始/三分钟体验指南.md'),
    welcome: await selOf('开始/欢迎与导览.md'),
  }
  await shot('5c-crossparent')
  const onlyClicked = c.san === 'true' && c.f2 !== 'true' && c.f3 !== 'true' && c.f4 !== 'true' && c.welcome !== 'true'
  report(
    '口径5c 跨父Shift点选：仅点击行入选（锚点不跨目录串选）',
    onlyClicked,
    `实测=${onlyClicked ? '仅点击行' : '异常'} ${JSON.stringify(c)}（f1=true 为活动文件高亮，非选区）`,
  )
} catch (e) {
  report('口径5', false, String(e).slice(0, 160))
}

// ================= 口径2：Shift+批量删除（确认关）→ 无弹窗直接删 =================
try {
  log('== 口径2 ==')
  await setCfg('trash', false)
  await expandDir('files', 'files/f1.md')
  await shiftDeleteViaMenu('files/f1.md', 'files/f3.md', 'files/f2.md')
  await shot('2-menu')
  await menuClick('删除')
  await shot('2-after')
  const dlg = await dlgText()
  const banner = await alertText()
  const g1 = await rowGone('files/f1.md')
  const g2 = await rowGone('files/f2.md')
  const g3 = await rowGone('files/f3.md')
  const keep = !await rowGone('files/f4.md')
  const t1 = existsSync(path.join(vault, '.trash', 'files', 'f1.md'))
  report(
    '口径2 确认关批量删：无弹窗无横幅三篇全消',
    !dlg && !banner && g1 && g2 && g3 && keep,
    `dlg="${dlg}" banner="${banner}" gone=${g1}/${g2}/${g3} f4留=${keep} trash1=${t1}`,
  )
} catch (e) {
  report('口径2', false, String(e).slice(0, 160))
}

// ================= 口径3：Shift+批量删除（确认开）→ 弹卡列「3 项」→ 确认全删 =================
try {
  log('== 口径3 ==')
  await setCfg('trash', true)
  await makeFiles(['files/g1.md', 'files/g2.md', 'files/g3.md'])
  await expandDir('files', 'files/g1.md')
  await shiftDeleteViaMenu('files/g1.md', 'files/g3.md', 'files/g2.md')
  await menuClick('删除')
  await shot('3-dialog')
  const dlg = await dlgText()
  const listed3 = dlg.includes('3 项') && dlg.includes('g1.md') && dlg.includes('g3.md')
  await confirmDeleteDialog('移入回收站 3 项')
  await shot('3-after')
  const banner = await alertText()
  const g1 = await rowGone('files/g1.md')
  const g2 = await rowGone('files/g2.md')
  const g3 = await rowGone('files/g3.md')
  report(
    '口径3 确认开批量删：弹卡列3项+确认后全删',
    listed3 && !banner && g1 && g2 && g3,
    `dlg="${dlg}" banner="${banner}" gone=${g1}/${g2}/${g3}`,
  )
} catch (e) {
  report('口径3', false, String(e).slice(0, 160))
}

// ================= 口径4：批量移动（选 2 篇 → 移动到 → 目标目录） =================
try {
  log('== 口径4 ==')
  await makeFiles(['files/h1.md', 'files/h2.md'])
  await expandDir('files', 'files/h1.md')
  await rowLoc('files/h1.md').click({ timeout: 10_000 })
  await sleep(400)
  await rowLoc('files/h2.md').click({ modifiers: ['Shift'], timeout: 10_000 })
  await sleep(400)
  await rowLoc('files/h1.md').click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await menuClick('移动到…')
  await shot('4-dialog')
  const dlg = await dlgText()
  const title2 = dlg.includes('移动 2 项到…')
  await moveViaDialog('方法')
  await shot('4-after')
  const banner = await alertText()
  const g1 = await rowGone('files/h1.md')
  const g2 = await rowGone('files/h2.md')
  const m1 = existsSync(path.join(vault, '方法', 'h1.md'))
  const m2 = existsSync(path.join(vault, '方法', 'h2.md'))
  report(
    '口径4 批量移动：弹卡列2项+选目标后两篇移入',
    title2 && !banner && g1 && g2 && m1 && m2,
    `title2=${title2} banner="${banner}" gone=${g1}/${g2} moved=${m1}/${m2}`,
  )
} catch (e) {
  report('口径4', false, String(e).slice(0, 160))
}

// ================= 口径6：回归——单行右键删除/移动 + Del 键 =================
try {
  log('== 口径6 ==')
  // 单行右键移动
  await makeFiles(['files/s1.md'])
  await expandDir('files', 'files/s1.md')
  await rowLoc('files/s1.md').click({ timeout: 10_000 })
  await sleep(300)
  await rowLoc('files/s1.md').click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await menuClick('移动到…')
  const dlg1 = await dlgText()
  await moveViaDialog('开始')
  const sm = existsSync(path.join(vault, '开始', 's1.md')) && (await rowGone('files/s1.md'))
  await shot('6-singlemove')
  report('口径6a 单行右键移动照常', sm && dlg1.includes('移动「s1.md」到…'), `title="${dlg1}" moved=${sm}`)
  // 单行右键删除（确认开 → 单卡）
  await rowLoc('files/f4.md').click({ timeout: 10_000 })
  await sleep(300)
  await rowLoc('files/f4.md').click({ button: 'right', timeout: 10_000 })
  await sleep(500)
  await menuClick('删除')
  await shot('6-singledel-dialog')
  const dlg2 = await dlgText()
  await confirmDeleteDialog('移入回收站')
  const sd = await rowGone('files/f4.md')
  const banner = await alertText()
  await shot('6-after')
  report('口径6b 单行右键删除照常', sd && dlg2.includes('删除「f4.md」？') && !banner, `dlg="${dlg2}" gone=${sd} banner="${banner}"`)
  // Del 键（确认关 → 直接删，无弹窗）。鼠标打开后焦点交正文（设计如此），先点行再把焦点还给行
  await setCfg('trash', false)
  await makeFiles(['files/k1.md'])
  await expandDir('files', 'files/k1.md')
  await rowLoc('files/k1.md').click({ timeout: 10_000 })
  await rowLoc('files/k1.md').focus()
  await sleep(400)
  await win.keyboard.press('Delete')
  await sleep(900)
  const dlg3 = await dlgText()
  const dk = await rowGone('files/k1.md')
  const banner3 = await alertText()
  await shot('6-delkey')
  report('口径6c Del 键照常：焦点行直接删', dk && !dlg3 && !banner3, `dlg="${dlg3}" gone=${dk} banner="${banner3}"`)
} catch (e) {
  report('口径6', false, String(e).slice(0, 160))
}

try { await Promise.race([app.close(), sleep(8000)]) } catch {}
try { app.process()?.kill('kill') } catch {}
log('app closed')
const pass = results.filter(Boolean).length
console.log(`\n${pass}/${results.length} 通过`)
process.exit(pass === results.length ? 0 : 1)
