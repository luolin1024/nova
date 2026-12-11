// 场景十七（编辑增强 M1：md 链接双链化，PRD docs/prd/2026-12-08-编辑增强-PRD.md 验收 s17）：
// ①建 [文字](相对.md) → links 与 [[目标]] 同构（反链面板同见）；②改名目标两种语法各自保持被重写；
// ③http/绝对路径/非 .md 排除（正链零新增）；④补全按 link_format 切换产出且互相可解析；
// ⑤md 链接胶囊渲染 + 点击打开 + 悬空进清单；⑥[[foo.md]] 既有解析不回归。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9420

/** 打开目录树笔记：点击行内 treeitem（行 div 不响应点击） */
const openNote = (path: string) => `document.querySelector('[data-row][data-path="${path}"] [role="treeitem"]').click()`
const contextMenu = (path: string) => `document.querySelector('[data-row][data-path="${path}"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 }))`
const menuItem = (text: string) => `[...document.querySelectorAll('[aria-label="文件操作"] [role="menuitem"]')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click()`

test('s17 md 链接：同构入库/改名保语法/排除边界/补全格式切换/胶囊点击/悬空清单', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s17')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链目标.md`, '# 双链目标\n\n这是双链目标的正文。\n')
  // 双写法同一目标（应按目标去重成一条）+ 悬空 md 链接 + [[foo.md]] 旧格式回归
  fs.writeFileSync(
    `${VAULT}/pages/混合页.md`,
    '# 混合页\n\nwiki 写法 [[双链目标]]，md 写法 [文字](双链目标.md)，旧式 [[双链目标.md]]，悬空 [缺失](不存在.md)。\n',
  )
  // 排除边界页：http / 盘符绝对路径 / 非 .md 扩展名 / 图片——都不能进 links
  fs.writeFileSync(
    `${VAULT}/pages/排除页.md`,
    '# 排除页\n\n[外部](https://example.com/a.md) [盘符](C:/x.md) [绝对](/etc/x.md) [pdf](doc.pdf) ![图](x.png)\n',
  )
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ① 打开双链目标：反链面板同见两种写法的源（links 表同构，双写法同目标只算一条） ----
    await page.evaluate(openNote('pages/双链目标.md'))
    const opened = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('这是双链目标的正文')`, 15000, 300)
    expect(opened, '双链目标已打开').toBeTruthy()
    const backlink = await until(page, `document.body.innerText.includes('反向链接') && document.body.innerText.includes('混合页')`, 15000, 300)
    expect(backlink, '反链面板出现混合页（wiki+md 双写法同构入库）').toBeTruthy()

    // ---- ③ 排除边界：打开排除页，正链零新增（本篇外链区不渲染） ----
    await page.evaluate(openNote('pages/排除页.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('[外部]')`, 15000, 300)
    await sleep(1200)
    expect(await page.evaluate(`document.body.innerText.includes('本篇外链')`), '排除页无本篇外链区（links 行数不变）').toBeFalsy()

    // ---- ⑤ 编辑器胶囊：md 链接渲染为胶囊（data-target 归一），点击打开目标；悬空进清单 ----
    await page.evaluate(openNote('pages/混合页.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('wiki 写法')`, 15000, 300)
    const mdPill = await until(page, `document.querySelector('.ProseMirror span.wiki-pill[data-target="双链目标"]') ? 'ok' : null`, 15000, 300)
    expect(mdPill, 'md 链接渲染为同款胶囊（data-target 归一剥 .md）').toBeTruthy()
    const pillCount = await page.evaluate(`document.querySelectorAll('.ProseMirror span.wiki-pill[data-target="双链目标"]').length`)
    expect(pillCount, 'wiki 与 md 两种写法各渲染一条胶囊（共用样式与点击链路）').toBeGreaterThanOrEqual(2)
    // 悬空 md 链接：虚线（unresolved 类）且目标不在已知标题里
    const danglingPill = await page.evaluate(`!!document.querySelector('.ProseMirror span.wiki-pill.wiki-unresolved[data-target="不存在"]')`)
    expect(danglingPill, '悬空 md 链接渲染为虚线胶囊').toBeTruthy()
    const danglingList = await until(page, `document.body.innerText.includes('本篇外链') && document.body.innerText.includes('悬空')`, 10000, 300)
    expect(danglingList, '悬空 md 链接进本篇外链悬空清单').toBeTruthy()
    // 点击胶囊 → 目标在旁窗格打开（openBesideByTitle 双链点击语义）。
    // PM 的 handleClick 由真实 mousedown/up 序列合成，必须用真实鼠标输入（evaluate 合成 click 不触发）
    await page.locator('.ProseMirror span.wiki-pill[data-target="双链目标"]').first().click()
    const jump = await until(page, `[...document.querySelectorAll('.ProseMirror')].some(p => p.textContent.includes('这是双链目标的正文'))`, 15000, 300)
    expect(jump, '点击胶囊打开目标笔记（旁窗格）').toBeTruthy()
    // 收起分屏，回到单栏继续
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('关闭') && b.closest('aside'))?.click()`)
    await sleep(600)

    // ---- ② 改名目标：两种语法都被重写且各自保持语法 ----
    await page.evaluate(contextMenu('pages/双链目标.md'))
    await until(page, `!!document.querySelector('[aria-label="文件操作"]')`, 8000, 200)
    await page.evaluate(menuItem('重命名'))
    const renamedPath = `${VAULT}/pages/双链新名.md`
    for (let t = 0; t < 10000 && !fs.existsSync(renamedPath); t += 300) {
      await page.evaluate(`(() => {
        const input = document.querySelector('[aria-label="新名称"]')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '双链新名')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        return true
      })()`)
      await sleep(300)
    }
    expect(fs.existsSync(renamedPath), '改名落盘').toBeTruthy()
    let mixed = ''
    for (let t = 0; t < 20000; t += 500) {
      mixed = fs.readFileSync(`${VAULT}/pages/混合页.md`, 'utf8')
      if (mixed.includes('[文字](双链新名.md)') && mixed.includes('[[双链新名]]')) break
      await sleep(500)
    }
    expect(mixed, 'md 链接被重写且保持 md 语法').toContain('[文字](双链新名.md)')
    expect(mixed, 'wiki 链接被重写且保持 wiki 语法').toContain('[[双链新名]]')
    expect(mixed, '旧目标零残留').not.toContain('双链目标.md)')
    expect(mixed).not.toContain('[[双链目标]]')
    expect(mixed, '旧式 [[x.md]] 语法同样被重写且保持').toContain('[[双链新名.md]]')

    // ---- ④ 补全格式切换：默认 wiki 插 [[ ]]；设置切 md 后插 [文字](x.md)，两格式互相解析 ----
    await page.evaluate(openNote('pages/混合页.md'))
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('wiki 写法')`, 15000, 300)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '补全甲：[[双链新'); return true })()`)
    const sug = await until(page, `[...document.querySelectorAll('.fixed.z-90 button')].map(b => b.textContent).join('|')`, 10000, 300)
    expect(String(sug), '补全候选列出双链新名').toContain('双链新名')
    await page.evaluate(`document.querySelector('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const wikiInsert = await until(page, `document.querySelector('.ProseMirror').textContent.includes('[[双链新名]]')`, 8000, 300)
    expect(wikiInsert, 'wiki 档补全插入 [[目标]]').toBeTruthy()
    // Ctrl+S 落盘（补全产物进入文件）
    await page.keyboard.press('Control+s')
    await sleep(800)

    // 设置 → 界面分组无关，直接走「文件与链接」组：打开设置
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await until(page, `!!document.querySelector('[aria-labelledby$="-title"]')`, 8000, 200)
    await page.evaluate(`[...document.querySelectorAll('nav[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    await until(page, `!!document.querySelector('[aria-labelledby$="-linkfmt"]')`, 8000, 200)
    await page.evaluate(`[...document.querySelectorAll('[role="radio"]')].find(b => (b.textContent ?? '').trim() === '[MD 链接]')?.click()`)
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    await sleep(800)

    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, ' 补全乙：[[双链新'); return true })()`)
    await until(page, `[...document.querySelectorAll('.fixed.z-90 button')].length > 0`, 10000, 300)
    await page.evaluate(`document.querySelector('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    const mdInsert = await until(page, `document.querySelector('.ProseMirror a[href="双链新名.md"]') ? 'ok' : null`, 8000, 300)
    expect(mdInsert, 'md 档补全插入为链接节点（href=目标.md）').toBeTruthy()
    await page.keyboard.press('Control+s')
    let disk = ''
    for (let t = 0; t < 20000; t += 500) {
      disk = fs.readFileSync(`${VAULT}/pages/混合页.md`, 'utf8')
      if (disk.includes('补全甲') && disk.includes('补全乙')) break
      await sleep(500)
    }
    expect(disk, '两种补全产物互相可解析（各语法原样落盘）').toContain('补全甲：[[双链新名]]')
    expect(disk).toContain('补全乙：[双链新名](双链新名.md)')
    await shot(page, 's17-final')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
