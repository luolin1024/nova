// 场景二十八（2026-12-09 永久删除卡死修复）：删除/回收站全链真删 + UI 不冻结。
// ①右键目录（含子目录）→ DeleteDialog → 永久删除：fs 真删（不经 .trash）、树刷新、主线程可交互；
// ②设置→文件与链接→回收站：彻底删除单条 / 含子目录条目 → fs 真删；③清空回收站 → .trash 清空
// + 状态行「回收站是空的」；④删后与清空后主线程可交互断言（evaluate 往返 < 500ms，「卡死」回归线）。
// 修复点：purge/clear 记 self_write 不回环同步（vault.rs）+ TrashSection memo/进度（2026-12-09）。
import fs from 'node:fs'
import type { Page } from '@playwright/test'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9448

const JS = {
  contextMenu: (path: string) => `document.querySelector('[data-row][data-path="${path}"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`,
  clickText: (text: string) => `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click()`,
  /** 行定位彻底删除：点行内「彻底删除」，再点同行的「再点一次确认」（同一按钮两段文本，入口两击） */
  rowPurge: (name: string) => `(() => { const li = [...document.querySelectorAll('li')].find(x => (x.textContent ?? '').includes(${JSON.stringify(name)}) && [...x.querySelectorAll('button')].some(b => ['彻底删除', '再点一次确认'].includes((b.textContent ?? '').trim()))); if (!li) return false; [...li.querySelectorAll('button')].find(x => ['彻底删除', '再点一次确认'].includes((x.textContent ?? '').trim()))?.click(); return true })()`,
  treeHas: (path: string) => `[...document.querySelectorAll('[data-row]')].some(r => r.dataset.path === ${JSON.stringify(path)})`,
  trashBtn: (text: string) => `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(text)})?.click(); return true })()`,
}

/** 主线程可交互断言：evaluate 往返毫秒数（冻结回归线 500ms） */
async function latencyUnder(page: Page, ms: number, label: string) {
  const t = Date.now()
  await page.evaluate('1+1')
  const spent = Date.now() - t
  expect(spent, `${label} 主线程往返 ${spent}ms < ${ms}ms（不冻结）`).toBeLessThan(ms)
}

/** 行定位彻底删除：两段式有击落竞态，重试点到 fs 真删为止 */
async function rowPurgeUntilGone(page: Page, name: string, fsPath: string) {
  for (let i = 0; i < 12; i++) {
    await page.evaluate(JS.rowPurge(name))
    await sleep(600)
    if (!fs.existsSync(fsPath)) return
  }
  throw new Error(`彻底删除未生效：${name}`)
}

test('s28 永久删除+回收站全链：真删、UI 不冻结、清空回收站', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('s28')
  const VAULT = `${dir}/vault`
  // 库：单文件 + 含子目录的目录 + 大目录（2100 文件，切片 B「删除期间可交互」断言的删除对象）
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.mkdirSync(`${VAULT}/proj/sub`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
  fs.writeFileSync(`${VAULT}/单删.md`, '# 单删\n')
  fs.writeFileSync(`${VAULT}/proj/a.md`, '# A\n')
  fs.writeFileSync(`${VAULT}/proj/sub/b.md`, '# B\n')
  fs.mkdirSync(`${VAULT}/big`, { recursive: true })
  for (let i = 0; i < 2100; i++) fs.writeFileSync(`${VAULT}/big/f${String(i).padStart(4, '0')}.md`, '# 大\n')
  // 回收站：单条文件 + 含子目录条目
  fs.mkdirSync(`${VAULT}/.trash/旧目录/内层`, { recursive: true })
  fs.writeFileSync(`${VAULT}/.trash/旧文件.md`, '# 旧\n')
  fs.writeFileSync(`${VAULT}/.trash/旧目录/x.md`, '# X\n')
  fs.writeFileSync(`${VAULT}/.trash/旧目录/内层/y.md`, '# Y\n')
  writeHomeConfig(home, VAULT, { delete_mode: 'permanent', delete_confirm: true })
  await sleep(1200)

  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    // 目录树就绪（后台索引完成后行才存在），再驱动右键菜单
    const treeReady = await until(page, JS.treeHas('proj'), 30000, 400)
    if (!treeReady) console.error('[s28-diag] body:', JSON.stringify((await page.evaluate('document.body.innerText.slice(0, 400)').catch(() => 'EVAL_FAIL'))))
    expect(treeReady, '目录树含 proj').toBeTruthy()

    // ---- ① 永久删除含子目录目录：弹窗确认 → fs 真删（不经 .trash）+ 树刷新 + 不冻结 ----
    await page.evaluate(JS.contextMenu('proj'))
    await sleep(300)
    await page.evaluate(JS.clickText('删除'))
    expect(await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), 'DeleteDialog 弹出').toBeTruthy()
    expect(await page.evaluate(`document.querySelector('[aria-labelledby="nova-delete-title"]').textContent.includes('将移入系统回收站')`), '弹窗标注永久删除新语义（系统回收站）').toBeTruthy()
    await page.evaluate(JS.clickText('永久删除'))
    expect(await until(page, `!${JS.treeHas('proj')}`, 10000, 300), '目录树移除 proj').toBeTruthy()
    expect(fs.existsSync(`${VAULT}/proj`), '目录 fs 真删').toBe(false)
    expect(fs.existsSync(`${VAULT}/.trash/proj`), '不经 .trash（永久删除）').toBe(false)
    await latencyUnder(page, 500, '永久删除目录后')

    // ---- ①b 永久删除单文件 ----
    expect(await until(page, JS.treeHas('单删.md'), 30000, 400), '目录树含单删').toBeTruthy()
    await page.evaluate(JS.contextMenu('单删.md'))
    await page.evaluate(JS.clickText('删除'))
    await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300)
    await page.evaluate(JS.clickText('永久删除'))
    expect(await until(page, `!${JS.treeHas('单删.md')}`, 10000, 300), '目录树移除单删').toBeTruthy()
    expect(fs.existsSync(`${VAULT}/单删.md`), '文件 fs 真删').toBe(false)
    await latencyUnder(page, 500, '永久删除文件后')
    await shot(page, 's28-permanent-done')

    // ---- ①c 永久删除大目录（2100 文件，切片 B）：删除进行中 UI 可交互 ----
    // 确认后立即并发探 get_settings（renderer→IPC→main→sidecar 全链）：删除期间 invoke 必须照常响应。
    // 慢盘 / Defender 下大目录删除分钟级；修复前删除期间子项事件漏成 vault-fs-changed 风暴，同步+重渲染循环卡死 UI。
    expect(await until(page, JS.treeHas('big'), 60000, 400), '目录树含 big（大目录索引完成）').toBeTruthy()
    {
      const samples: number[] = []
      let probing = true
      const probe = (async () => {
        while (probing) {
          const t = Date.now()
          await page.evaluate(`window.__TAURI_INTERNALS__.invoke('get_settings', {})`)
          samples.push(Date.now() - t)
          await sleep(150)
        }
      })().catch(() => {})
      await page.evaluate(JS.contextMenu('big'))
      await sleep(300)
      await page.evaluate(JS.clickText('删除'))
      expect(await until(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 8000, 300), 'DeleteDialog 弹出（big）').toBeTruthy()
      await page.evaluate(JS.clickText('永久删除'))
      expect(await until(page, `!${JS.treeHas('big')}`, 120000, 200), '目录树移除 big').toBeTruthy()
      expect(fs.existsSync(`${VAULT}/big`), '大目录 fs 真删').toBe(false)
      probing = false
      await probe
      const worst = samples.reduce((m, x) => Math.max(m, x), 0)
      expect(samples.length, '删除期间至少采到 2 个并发 invoke 样本').toBeGreaterThanOrEqual(2)
      expect(worst, `删除进行中 get_settings 最大 ${worst}ms < 500ms（删除中 UI 可交互）`).toBeLessThan(500)
    }
    await latencyUnder(page, 500, '永久删除大目录后')

    // ---- ② 设置 → 文件与链接 → 回收站 ----
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await sleep(600)
    await page.evaluate(`[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`)
    expect(await until(page, `document.body.innerText.includes('旧文件')`, 15000, 300), '回收站列出条目').toBeTruthy()

    // 彻底删除单条文件：两段式有击落竞态 → 重试驱动，fs 真删为准
    await rowPurgeUntilGone(page, '旧文件.md', `${VAULT}/.trash/旧文件.md`)
    expect(await until(page, `[...document.querySelectorAll('li')].every(x => !(x.textContent ?? '').includes('旧文件'))`, 10000, 300), '列表移除旧文件行').toBeTruthy()
    await latencyUnder(page, 500, '彻底删除单条后')

    // 彻底删除含子目录条目：整目录消失
    await rowPurgeUntilGone(page, '旧目录', `${VAULT}/.trash/旧目录`)
    expect(await until(page, `[...document.querySelectorAll('li')].every(x => !(x.textContent ?? '').includes('旧目录'))`, 10000, 300), '列表移除旧目录行').toBeTruthy()
    await latencyUnder(page, 500, '彻底删除目录后')

    // ---- ③ 清空回收站：预置大条目量（慢删路径）→ fs 清空 + 不冻结 ----
    for (let i = 0; i < 2000; i++) fs.writeFileSync(`${VAULT}/.trash/j${i}.md`, '# J\n')
    // TrashSection 是 memo 组件且不订阅 store：直接改盘不刷新 —— 重开设置弹窗重挂载
    await page.evaluate(JS.clickText('取消'))
    await sleep(400)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
    await sleep(600)
    await page.evaluate(`[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`)
    // sidecar 分页合同（铁律「无全量端点」）：trash_list 缺省 200 条、mtime 秒降序分组内路径升序——
    // 2000 条预置的首屏只含末段秒组的条目。断言按意图收口：重挂载后新增条目在列表中即可见
    const listed = await until(page, `Array.from(document.querySelectorAll('li')).some(x => /j\\d{4}\\.md/.test(x.textContent ?? ''))`, 20000, 400)
    expect(listed, '重挂载后列出新增条目（首屏含新预置条目）').toBeTruthy()
    for (let i = 0; i < 30; i++) {
      await page.evaluate(JS.trashBtn('清空回收站'))
      await sleep(300)
      await page.evaluate(JS.trashBtn('再点一次确认清空（不可恢复）'))
      await sleep(700)
      if (fs.readdirSync(`${VAULT}/.trash`).length === 0) break
    }
    expect(await until(page, `document.body.innerText.includes('回收站是空的')`, 60000, 500), '清空完成（回收站是空的）').toBeTruthy()
    await latencyUnder(page, 500, '清空回收站后')
    await shot(page, 's28-clear-done')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
