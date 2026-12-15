// FuncTest W4 新面窄复验（第五轮）：编辑卡闭环 / 四象限拖拽落库 / 建议卡两链 / 勾选链回归 + AC9 一眼。
// sidecar = NOVA_E2E_CORE（05:38+，含 todo_edit/note_exists/recommend_location）。
import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, killPid, ROOT, type App } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-functest-w123-1215')
const SHOTS = `${RUN}/shots`
const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`

function stageF(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata` }
}
async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}
const setInput = (sel: string, value: string) => `(() => {
  const el = document.querySelector('${sel}')
  const setter = el instanceof HTMLTextAreaElement ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set : Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  el.focus(); setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`
const setSelect = (sel: string, value: string) => `(() => {
  const el = document.querySelector('${sel}')
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
  el.focus(); setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`
const invoke = (page: Page, expr: string) => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${expr}))`)

/** 快建手动任务（任务清单模式内） */
async function quickCreate(page: Page, text: string) {
  await page.evaluate(setInput('[aria-label="任务内容"]', text))
  await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button, [aria-label="新建任务"] button')].find(b => (b.textContent ?? '').trim() === '新建任务')?.click()`)
  expect(await until(page, `[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes(${JSON.stringify(text)}))`, 20000, 400), `快建 ${text} 入列`).toBeTruthy()
}

/** 打开某手动/孤儿行的编辑卡 */
async function openEdit(page: Page, text: string) {
  await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes(${JSON.stringify(text)})); li?.querySelector('[aria-label="编辑 ${text}"]')?.click(); return true })()`)
  expect(await until(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 10000, 300), '编辑卡打开').toBeTruthy()
  await sleep(200)
}

/** 提交编辑卡（保存）并等卡关 */
async function saveEdit(page: Page) {
  await page.evaluate(`(() => { const card = document.querySelector('[aria-label="编辑任务"]'); [...card.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')?.click(); return true })()`)
  expect(await until(page, `!document.querySelector('[aria-label="编辑任务"]')`, 10000, 300), '保存后卡关闭').toBeTruthy()
  await sleep(400)
}

const todoRow = (page: Page, text: string) => invoke(page, `[{ root: JSON.stringify(page) }]`).then(() => '')

// ---------- W5-T1：编辑卡闭环 ----------
test('W5-T1 编辑卡：改文本/截止/重复四型/重要/紧急 → todo_edit 落库 + 行徽标联动', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('w5t1')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9480, home, userdata)
  const page = app.page
  const getRow = () => page.evaluate(`window.__TAURI_INTERNALS__.invoke('todo_list', { root: ${JSON.stringify(VAULT)} })`)
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300), '任务清单打开').toBeTruthy()
    await quickCreate(page, '快建任务甲')

    // 快建默认（无重复/无标记）
    let row = (await getRow() as { text: string; due: string; recurrence: string; important: boolean; urgent: boolean }[]).find(t => t.text === '快建任务甲')
    expect(row, '行在库').toBeTruthy()
    expect(row!.important, '默认不-important').toBe(false)
    expect(row!.urgent, '默认不-urgent').toBe(false)

    // ① 文本 + 截止 + 重复=每天
    await openEdit(page, '快建任务甲')
    await page.evaluate(setInput('[aria-label="编辑任务"] [aria-label="任务内容"]', '快建任务甲改'))
    await page.evaluate(setInput('[aria-label="编辑任务"] [aria-label="截止日"]', '2026-12-20'))
    await page.evaluate(setSelect('[aria-label="编辑任务"] [aria-label="重复规则"]', 'daily'))
    await saveEdit(page)
    row = (await getRow() as typeof row[]).find(t => t.text === '快建任务甲改')
    expect(row, '文本已改').toBeTruthy()
    expect(row!.due.startsWith('2026-12-20'), '截止日落库').toBeTruthy()
    expect(row!.recurrence, 'recurrence=daily').toBe('daily')
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('每天'))`), '行重复章「每天」联动').toBeTruthy()

    // ② 重复=每周选星期（勾周一）
    await openEdit(page, '快建任务甲改')
    await page.evaluate(setSelect('[aria-label="编辑任务"] [aria-label="重复规则"]', 'weekly'))
    expect(await until(page, `(() => { const g = document.querySelector('[aria-label="每周星期"]'); if (!g) return null; const cb = g.querySelector('input[type="checkbox"]'); const day = [...g.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '一'); if (!day) return null; day.click(); return 'ok' })()`, 8000, 200), '勾选周一').toBe('ok')
    await saveEdit(page)
    row = (await getRow() as typeof row[]).find(t => t.text === '快建任务甲改')
    expect(row!.recurrence, 'recurrence=weekly:1').toBe('weekly:1')
    expect(await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('每周') || li.textContent.includes('周一'))`), '行重复章每周联动').toBeTruthy()

    // ③ 重复=工作日
    await openEdit(page, '快建任务甲改')
    await page.evaluate(setSelect('[aria-label="编辑任务"] [aria-label="重复规则"]', 'weekdays'))
    await saveEdit(page)
    row = (await getRow() as typeof row[]).find(t => t.text === '快建任务甲改')
    expect(row!.recurrence, 'recurrence=weekdays').toBe('weekdays')

    // ④ 重复=自定义 3 天
    await openEdit(page, '快建任务甲改')
    await page.evaluate(setSelect('[aria-label="编辑任务"] [aria-label="重复规则"]', 'custom'))
    await until(page, `!!document.querySelector('[aria-label="重复间隔天数"]')`, 5000, 200)
    await page.evaluate(setInput('[aria-label="重复间隔天数"]', '3'))
    await saveEdit(page)
    row = (await getRow() as typeof row[]).find(t => t.text === '快建任务甲改')
    expect(row!.recurrence, 'recurrence=custom:3').toBe('custom:3')

    // ⑤ 重要 + 紧急 → 行徽标联动
    await openEdit(page, '快建任务甲改')
    await page.evaluate(`(() => { const card = document.querySelector('[aria-label="编辑任务"]'); card.querySelector('[aria-label="重要"]').click(); card.querySelector('[aria-label="紧急"]').click(); return true })()`)
    await saveEdit(page)
    row = (await getRow() as typeof row[]).find(t => t.text === '快建任务甲改')
    expect(row!.important && row!.urgent, 'important/urgent 落库').toBeTruthy()
    expect(await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('快建任务甲改')); return li && li.textContent.includes('重要') && li.textContent.includes('紧急') ? 'ok' : null })()`), '行重要/紧急徽标联动').toBe('ok')
    await shotF(page, 'w5t1-edit-card-done')

    // ⑥ 四象限视图联动：任务落「重要 · 紧急」格
    await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button')].find(b => (b.textContent ?? '').trim() === '四象限')?.click()`)
    expect(await until(page, `(() => { const cell = document.querySelector('[aria-label="重要 · 紧急"]'); return cell && cell.textContent.includes('快建任务甲改') ? 'ok' : null })()`, 10000, 300), '四象限格随落库联动').toBe('ok')
    await shotF(page, 'w5t1-quad-sync')
  } catch (e) { await shotF(page, 'w5t1-fail'); throw e } finally { await stopAll() }
})

// ---------- W5-T2：四象限拖拽落库 ----------
test('W5-T2 四象限拖拽：默认第四格 → 拖到重要·紧急 → important/urgent 落库 + 视图刷新保持', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('w5t2')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9481, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300), '任务清单打开').toBeTruthy()
    await quickCreate(page, '拖拽任务乙')
    // 切四象限视图
    await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button')].find(b => (b.textContent ?? '').trim() === '四象限')?.click()`)
    expect(await until(page, `(() => { const cell = document.querySelector('[aria-label="不重要 · 不紧急"]'); return cell && cell.textContent.includes('拖拽任务乙') ? 'ok' : null })()`, 10000, 300), '默认落第四格').toBe('ok')
    // HTML5 拖拽：dragstart（携带 id）→ 目标格 dragover+drop
    const dragged = await page.evaluate(`(() => {
      const src = [...document.querySelectorAll('[aria-label="不重要 · 不紧急"] [draggable="true"]')].find(el => el.textContent.includes('拖拽任务乙'))
      if (!src) return 'no-card'
      const dt = new DataTransfer()
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      const dst = document.querySelector('[aria-label="重要 · 紧急"]')
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      return 'ok'
    })()`)
    expect(dragged, '拖拽事件派发').toBe('ok')
    expect(await until(page, `(() => { const cell = document.querySelector('[aria-label="重要 · 紧急"]'); return cell && cell.textContent.includes('拖拽任务乙') ? 'ok' : null })()`, 10000, 300), '卡片落到重要·紧急格').toBe('ok')
    const row = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('todo_list', { root: ${JSON.stringify(VAULT)} })`).then(ts => ts.find(t => t.text === '拖拽任务乙'))
    expect(row?.important, 'important 落库').toBe(true)
    expect(row?.urgent, 'urgent 落库').toBe(true)
    await shotF(page, 'w5t2-quad-dropped')
    // 视图刷新保持：切清单再回四象限
    await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button')].find(b => (b.textContent ?? '').trim() === '清单')?.click()`)
    await sleep(400)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] button')].find(b => (b.textContent ?? '').trim() === '四象限')?.click()`)
    expect(await until(page, `(() => { const cell = document.querySelector('[aria-label="重要 · 紧急"]'); return cell && cell.textContent.includes('拖拽任务乙') ? 'ok' : null })()`, 10000, 300), '视图切换后仍落重要·紧急').toBe('ok')
    await shotF(page, 'w5t2-quad-kept')
  } catch (e) { await shotF(page, 'w5t2-fail'); throw e } finally { await stopAll() }
})

// ---------- W5-T3：建议卡两链 ----------
test('W5-T3 建议卡：向量就绪 + ≥10 篇 → 新建出卡（存这里/换个位置/取消）；空库直建', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { dir, home, userdata } = stageF('w5t3')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages/产品调研`, { recursive: true })
  fs.mkdirSync(`${VAULT}/pages/会议纪要`, { recursive: true })
  const themes = ['向量检索原理', '产品调研方法', '会议纪要模板', '竞品分析框架', '用户访谈要点', '数据库索引优化', '前端性能优化', '团队协作规范', '周报复盘技巧', '知识管理实践']
  themes.forEach((t, i) => {
    fs.writeFileSync(`${VAULT}/pages/${i % 2 === 0 ? '产品调研' : '会议纪要'}/${t}.md`, `# ${t}\n\n${t}的正文：记录关键要点与后续动作，方便向量检索命中。第${i + 1}篇。\n`)
  })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n这是活跃笔记的正文摘录，用于给推荐器 content_hint 信号：本篇讨论向量检索与本地知识库。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9482, home, userdata)
  const page = app.page
  try {
    const warns: string[] = []
    page.on('console', m => { if (m.type() === 'warning' && m.text().includes('recommend_location')) warns.push(m.text().slice(0, 120)) })
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 向量模型就绪（设置 → 智能体 → 向量模型 → 下载）
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '智能体')?.click()`)
    await until(page, `document.body.innerText.includes('向量模型')`, 15000, 400)
    if (!(await page.evaluate(`document.body.innerText.includes('已安装')`))) {
      await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('下载（约 24 MB）'))?.click()`)
      expect(await until(page, `(() => { const t = document.body.innerText; return t.includes('已安装') ? 'ok' : (t.includes('下载失败') ? 'err' : null) })()`, 240000, 3000), '内置向量模型下载完成').toBe('ok')
    }
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(600)

    // (a) 侧栏「+」新建（活跃笔记有内容）→ 建议卡（先直探 recommend_location 信号）
    await sleep(3000)
    const probe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('recommend_location', { root: ${JSON.stringify(VAULT)}, title: '主页', contentHint: '本篇讨论向量检索与本地知识库。' }).then(v => JSON.stringify(v)).catch(e => 'ERR:' + String(e).slice(0, 100))`)
    console.log('[W5T3] recommend probe:', probe)
    const metas = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(VAULT)}, limit: 500, offset: 0 })`).then(v => (Array.isArray(v) ? v.length : JSON.stringify(v))).catch(e => 'ERR:' + String(e).slice(0, 80))
    console.log('[W5T3] metas:', metas)
    const listNotesProbe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(VAULT)}, limit: 100, offset: 0 }).then(v => Array.isArray(v) ? v.length : 'SHAPE:' + JSON.stringify(v).slice(0, 80)).catch(e => 'ERR:' + String(e).slice(0, 80))`)
    console.log('[W5T3] list_notes paged:', listNotesProbe)
    await page.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
    await sleep(8000)
    console.log('[W5T3] after-click diag:', JSON.stringify(await page.evaluate(`(() => ({ card: !!document.querySelector('[aria-label="AI 推荐位置"]'), toasts: [...document.querySelectorAll('[role="status"]')].map(e => (e.textContent ?? '').slice(0, 60)), tabs: document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length }))()`)))
    const card = await until(page, `!!document.querySelector('[aria-label="AI 推荐位置"]')`, 60000, 800)
    expect(card, '建议卡出现（含标题回退信号）').toBeTruthy()
    const cardText = await page.evaluate(`document.querySelector('[aria-label="AI 推荐位置"]').innerText`)
    expect(cardText, '卡带目标目录与理由').toContain('存这里')
    await shotF(page, 'w5t3-suggest-card')
    // [换个位置] 重算（卡仍在）
    await page.evaluate(`(() => { const d = document.querySelector('[aria-label="AI 推荐位置"]'); [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '换个位置')?.click(); return true })()`)
    await sleep(2000)
    expect(await page.evaluate(`!!document.querySelector('[aria-label="AI 推荐位置"]')`), '换个位置后卡仍在（重算）').toBeTruthy()
    // [存这里] → 落推荐目录：dir 以卡上当前显示为准（前面「换个位置」可能重算过推荐）
    const cardDir = await page.evaluate(`(() => { const d = document.querySelector('[aria-label="AI 推荐位置"]'); const span = [...d.querySelectorAll('p span')].map(e => (e.textContent ?? '').trim()).find(t => t && t !== '推荐存放位置'); return span ?? '' })()`)
    await page.evaluate(`(() => { const d = document.querySelector('[aria-label="AI 推荐位置"]'); [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '存这里')?.click(); return true })()`)
    expect(await until(page, `!document.querySelector('[aria-label="AI 推荐位置"]')`, 15000, 400), '存这里后卡关').toBeTruthy()
    await sleep(1500)
    const recPath = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(VAULT)}, limit: 500, offset: 0 }).then(ms => ms.filter(m => m.path !== 'pages/主页.md').map(m => m.path))`)
    // [存这里] 建出的新文件在卡上 dir 里（dir='' 显示为「知识库根目录」= 库根），而非默认 pages 根
    const expectPath = cardDir === '' || cardDir === '知识库根目录' ? '未命名.md' : `${cardDir}/未命名.md`
    const inRec = (recPath as string[]).find(p => p === expectPath)
    expect(inRec, `落推荐目录（卡上 dir=${cardDir}，实测新文件=${JSON.stringify((recPath as string[]).filter(p => p.includes('未命名') || !p.includes('/')))}`).toBeTruthy()
    await shotF(page, 'w5t3-saved-here')

    // 取消链：切回主页签（新签示弱信号会让 recommend 返回空 → 不出卡直建，非取消路径）→ 再走一次新建 → 卡 → 关闭 → 落默认 pages/
    await page.evaluate(`(() => { const tab = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').includes('主页')); tab?.click(); return !!tab })()`)
    await sleep(600)
    await page.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="AI 推荐位置"]')`, 60000, 800), '第二次新建仍出卡').toBeTruthy()
    await page.evaluate(`(() => { const d = document.querySelector('[aria-label="AI 推荐位置"]'); d.querySelector('[aria-label="关闭"]')?.click(); return true })()`)
    expect(await until(page, `!document.querySelector('[aria-label="AI 推荐位置"]')`, 10000, 300), '关闭后卡关').toBeTruthy()
    await sleep(1500)
    const paths2 = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(VAULT)}, limit: 500, offset: 0 }).then(ms => ms.map(m => m.path))`)
    const newInPages = (paths2 as string[]).find(p => p.startsWith('pages/') && !(recPath as string[]).includes(p))
    expect(newInPages, `取消 → 原落点 pages/（${newInPages}）`).toBeTruthy()
    await shotF(page, 'w5t3-cancel-default')

    // [[ 选「新建」→ 同卡：在取消链建出的空笔记里键入无候选查询（'向量资料' 不命中任何标题/路径子序
    //  → 补全出「＋ 新建」项），点选后 createByTitle 以标题为信号走 suggestLocation → 建议卡
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); return !!pm })()`)
    await page.keyboard.type('[[向量资料')
    // 补全项的处理器是 onMouseDown（防编辑器失焦），合成 click 不触发——须派发 mousedown
    const newItem = await until(page, `(() => { const el = [...document.querySelectorAll('button')].find(e => (e.textContent ?? '').includes('＋ 新建「') && e.offsetParent !== null); if (!el) return null; el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return 'ok' })()`, 8000, 200)
    expect(newItem, '[[ 补全出现「＋ 新建」项并点选').toBe('ok')
    expect(await until(page, `!!document.querySelector('[aria-label="AI 推荐位置"]')`, 30000, 500), 'wiki 双链新建 → 建议卡出现').toBeTruthy()
    await page.evaluate(`(() => { const d = document.querySelector('[aria-label="AI 推荐位置"]'); [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '存这里')?.click(); return true })()`)
    expect(await until(page, `!document.querySelector('[aria-label="AI 推荐位置"]')`, 15000, 400), 'wiki 双链新建经卡落库').toBeTruthy()
    expect(warns.length, '无 recommend_location 失败 warn').toBe(0)
    await shotF(page, 'w5t3-wiki-new-card')
  } catch (e) { await shotF(page, 'w5t3-fail'); throw e } finally { await stopAll() }

  // 空库（<10 篇）不出卡直建
  const s2 = stageF('w5t3b')
  const V2 = `${s2.dir}/小库`
  fs.mkdirSync(`${V2}/pages`, { recursive: true })
  fs.writeFileSync(`${V2}/pages/主页.md`, '# 主页\n\n唯一一篇。\n')
  writeHomeConfig(s2.home, V2)
  const appB = await launchApp(9483, s2.home, s2.userdata)
  const pageB = appB.page
  try {
    await until(pageB, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(pageB)
    await pageB.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
    await sleep(2500)
    expect(await pageB.evaluate(`!document.querySelector('[aria-label="AI 推荐位置"]')`), '空库不出卡').toBeTruthy()
    expect(await until(pageB, `window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(V2)}, limit: 500, offset: 0 }).then(ms => (Array.isArray(ms) ? ms.length : 0) >= 2 ? 'ok' : null)`, 20000, 500), '直建成功（pages/ 下新笔记）').toBe('ok')
    await shotF(pageB, 'w5t3b-empty-direct')
  } catch (e) { await shotF(pageB, 'w5t3b-fail'); throw e } finally { await stopAll() }
})

// ---------- W5-T4：笔记勾选链回归 ----------
test('W5-T4 勾选链回归：笔记键入勾选项 → 任务清单聚合 → chip 跳回 → 回写 .md → 应用内删源行消失', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('w5t4')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9484, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 先经标签栏＋建新笔记（<10 篇无建议卡直建），再真键入勾选行。
    // W4Fix6 活体取证：新签光标默认落标题行（Notion「新页先落标题」同款语义），键入前须送进正文；
    // 键入带 50ms/键节奏——delay=0 连击时 bullet→task 两级输入规则在 DOM 重建中丢步，'- [ ] ' 成 bullet 残文
    await page.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
    await sleep(1500)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); return !!pm })()`)
    await page.keyboard.press('Control+End')
    await page.keyboard.press('Enter')
    await page.keyboard.type('- [ ] 验证项', { delay: 50 })
    await sleep(1500)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    expect(await until(page, `(() => { const ok = [...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('验证项')); if (!ok) { document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click(); setTimeout(() => document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click(), 600) } return ok ? 'ok' : null })()`, 60000, 1000), '勾选项聚合（source=note 行）').toBeTruthy()
    // 点来源 chip 跳回笔记
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('验证项')); [...li.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('未命名'))?.click(); return true })()`)
    const jumped = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('验证项') ? 'ok' : null`, 15000, 300)
    expect(jumped, '来源 chip 跳回笔记').toBe('ok')
    // 勾选翻转回写 .md
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    await until(page, `!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300)
    await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('验证项')); li.querySelector('input[type="checkbox"]').click() })()`)
    // 直建新笔记落 pages/未命名.md；Milkdown 任务项序列化用 * 做行首（回写翻转后 = [x] 验证项），断言不带行首符
    const onDisk = await until<string>(page, `window.__TAURI_INTERNALS__.invoke('read_note', { root: ${JSON.stringify(VAULT)}, path: 'pages/未命名.md' }).then(r => (r.content ?? '').includes('[x] 验证项') ? 'flipped' : null)`, 15000, 400)
    expect(onDisk, '勾选回写 .md 为 [x]').toBe('flipped')
    await shotF(page, 'w5t4-note-chain')
    // 应用内回收站删源 → 行消失
    await page.evaluate(`${modeBtn('知识库')}.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`(() => { document.querySelector('[data-row][data-path="pages/未命名.md"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); return true })()`)
    await sleep(300)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), '删除确认弹窗').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '移入回收站' && b.offsetParent !== null)?.click()`)
    await sleep(1500)
    await page.evaluate(`${modeBtn('任务清单')}.click()`)
    await sleep(600)
    expect(await page.evaluate(`![...document.querySelectorAll('[aria-label="任务清单"] li')].some(li => li.textContent.includes('验证项'))`), '应用内删源 → 待办行消失').toBeTruthy()
    await shotF(page, 'w5t4-after-trash')
  } catch (e) { await shotF(page, 'w5t4-fail'); throw e } finally { await stopAll() }
})

// ---------- W5-T5：AC9 一眼（商店导入钮可读） ----------
test('W5-T5 AC9 一眼：技能商店扫描候选与导入钮在位可读', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { dir, home, userdata } = stageF('w5t5')
  const VAULT = `${dir}/演示库`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认笔记。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(9485, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '智能体')?.click()`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="智能体设置页签"] button')].find(b => (b.textContent ?? '').trim() === '技能')?.click()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('技能商店'))?.click()`)
    const readable = await until(page, `(() => {
      const lb = document.querySelector('[aria-label=\"外部技能候选\"]')
      if (!lb || lb.querySelectorAll('li').length < 10) return null
      const btn = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '导入')
      return btn && btn.offsetParent !== null && (btn.textContent ?? '').trim() === '导入' ? 'ok' : null
    })()`, 30000, 500)
    expect(readable, '商店候选扫描在位 + 导入钮文字可读').toBe('ok')
    await shotF(page, 'w5t5-ac9-glance')
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
  } catch (e) { await shotF(page, 'w5t5-fail'); throw e } finally { await stopAll() }
})
