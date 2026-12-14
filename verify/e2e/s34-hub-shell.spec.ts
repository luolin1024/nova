// 场景三十四（T-107 批3 B + T-113 ①②，负责人 1214-确认单 §12）：
// ①信息中心容器壳：RSS / GitHub 两页签（tablist 切换）、RSS 空态利他文案、GitHub 页签可达、
//   RSS 聚合原功能回归（fixture feed → 去重落盘 → 二拉新增 0）。hub_fetch 网络跳在壳 main 进程
//   （net.fetch，hubGuard 拒本地回环，无公网 https fixture 可用），专测在 __TAURI_INTERNALS__
//   桥面只拦 hub_fetch 一条命令返回 fixture XML——渲染器组件链、hub.ts 解析/去重、sidecar 落盘全真。
// ②T-113①：主页编辑卡片 popover ↑↓ 带 tooltip（title）且命中区 ≥24px，↑ 真点排序生效。
// ③T-113②：反馈框显式 ✕ 可关、maxLength=2000（超长给利他提示，2001 字输入被截到 2000）。
// ④导航文案：全界面无「定时任务」残留（T-111 已统一「工作流」）。
import fs from 'node:fs'
import { execSync } from 'node:child_process'
import { createServer } from 'node:https'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure } from './helpers'

const PORT = 9440
// fixture 主机名走 --host-resolver-rules 映射到 127.0.0.1 的本地 https 服务（hubGuard 只看主机名字符串：
// 非内网字面量/保留后缀 → 放行），壳 main net.fetch 全链路真跑；自签证书配 --ignore-certificate-errors
const FIXTURE_HOST = 'fixture.nova-e2e.invalid'
const FEED_URL = `https://${FIXTURE_HOST}/feed.xml`
const FEED_DIR = `收集箱/RSS/${FIXTURE_HOST}`
/** fixture 命中计数（0 = 壳 net.fetch 根本没到本地服务器） */
let hits = 0

/** 最小 RSS 2.0 fixture：CDATA 标题 + HTML 描述 + guid（与 hub.test.ts 同形状） */
const FEED_XML = `<?xml version="1.0"?><rss version="2.0"><channel><title>测试博客</title>
<item><title>第一篇 <![CDATA[CDATA 标题]]></title><description><p>正文甲</p></description><guid>g-1</guid><link>https://x.example/1</link></item>
<item><title>第二篇</title><description>正文乙</description><guid isPermaLink="false">g-2</guid></item>
</channel></rss>`

test('s34 信息中心壳 + T-113 打磨', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s34')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHomeConfig(home, VAULT)

  // 本地 https fixture：自签证书（openssl，2 天）+ 关闭即停；miniforge openssl 找不到系统 cnf，随目录给一份最小配置
  fs.writeFileSync(`${dir}/openssl.cnf`, '[req]\ndistinguished_name=dn\n[dn]\n')
  execSync(`openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 2 -nodes -subj "/CN=${FIXTURE_HOST}"`, { cwd: dir, stdio: 'ignore', env: { ...process.env, OPENSSL_CONF: `${dir}/openssl.cnf` } })
  const fixtureSrv = createServer(
    { key: fs.readFileSync(`${dir}/key.pem`), cert: fs.readFileSync(`${dir}/cert.pem`) },
    (_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/xml' }); res.end(FEED_XML) },
  ).listen(0)
  const listening = Promise.withResolvers<void>()
  fixtureSrv.on('listening', () => listening.resolve())
  await listening.promise
  const addr = fixtureSrv.address()
  if (!addr || typeof addr !== 'object') throw new Error('fixture 端口未就绪')
  const feedUrl = `https://${FIXTURE_HOST}:${addr.port}/feed.xml`

  const app = await launchApp(PORT, home, userdata, {}, [
    `--host-resolver-rules=MAP ${FIXTURE_HOST} 127.0.0.1`,
    '--ignore-certificate-errors',
  ])
  const page = app.page
  const pullLogs: string[] = []
  page.on('console', m => { if (m.text().includes('[pullone]')) pullLogs.push(m.text().slice(0, 300)) })
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- ④导航文案一致：无「定时任务」残留 ----
    const stale = await page.evaluate(`[...document.querySelectorAll('button,[role="tab"]')].filter(b => (b.textContent ?? '').includes('定时任务')).length`)
    expect(stale, '界面无「定时任务」字样').toBe(0)

    // ---- T-113②：反馈框 ✕ + maxLength 2000 ----
    await page.evaluate(`document.querySelector('[aria-label="反馈"]')?.click()`)
    const dlg = `[aria-labelledby="nova-feedback-title"]`
    expect(await until(page, `!!document.querySelector('${dlg}')`), '反馈框打开').toBeTruthy()
    const meta = await page.evaluate(`(() => {
      const ta = document.querySelector('${dlg} textarea')
      const x = document.querySelector('${dlg} [aria-label="关闭"]')
      return { max: ta?.getAttribute('maxLength'), title: x?.getAttribute('title') }
    })()`)
    expect(meta.max, 'textarea maxLength=2000').toBe('2000')
    expect(meta.title, '✕ 带 tooltip').toBe('关闭')
    // 填到 2000（原生 setter）→ 利他上限提示出现；再真键盘敲两键被 maxLength 拒（超长用户路径被截）
    await page.evaluate(`(() => {
      const ta = document.querySelector('${dlg} textarea')
      ta.focus()
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(ta, '字'.repeat(2000))
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const atCap = await page.evaluate(`(() => ({
      len: document.querySelector('${dlg} textarea').value.length,
      hint: [...document.querySelectorAll('${dlg} p')].some(p => p.textContent?.includes('已到 2000 字上限')),
    }))()`)
    expect(atCap.len, '2000 字到位').toBe(2000)
    expect(atCap.hint, '到上限给利他提示').toBeTruthy()
    await page.keyboard.type('ab')
    const over = await page.evaluate(`document.querySelector('${dlg} textarea').value.length`)
    expect(over, '真键盘超长输入被 maxLength 截住（仍 2000）').toBe(2000)
    const hintStays = await page.evaluate(`[...document.querySelectorAll('${dlg} p')].some(p => p.textContent?.includes('已到 2000 字上限'))`)
    expect(hintStays, '超长后利他提示保持').toBeTruthy()
    await page.evaluate(`document.querySelector('${dlg} [aria-label="关闭"]').click()`)
    await sleep(300)
    expect(await page.evaluate(`!!document.querySelector('${dlg}')`), '✕ 真点击可关').toBeFalsy()

    // ---- ①信息中心容器壳：入口 + 两页签 ----
    await page.evaluate(`document.querySelector('[aria-label="信息中心"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="信息中心视图"]')`), '信息中心打开').toBeTruthy()
    const tabs = await page.evaluate(`(() => {
      const list = document.querySelector('[aria-label="信息中心页签"]')
      const ts = [...(list?.querySelectorAll('[role="tab"]') ?? [])]
      return { n: ts.length, labels: ts.map(t => t.textContent), sel: ts.find(t => t.getAttribute('aria-selected') === 'true')?.textContent }
    })()`)
    expect(tabs.n, '恰两页签').toBe(2)
    expect(tabs.labels, 'RSS / GitHub').toEqual(['RSS', 'GitHub'])
    expect(tabs.sel).toBe('RSS')

    // RSS 空态利他文案（空库口径：给下一步动作）
    const emptyRss = await page.evaluate(`[...document.querySelectorAll('[aria-label="信息中心视图"] p')].some(p => p.textContent?.includes('贴上订阅地址'))`)
    expect(emptyRss, 'RSS 空态利他文案').toBeTruthy()

    // 加 RSS 源 → boot 自动拉取 → 壳 net.fetch 经 resolver 映射打到本地 fixture → 两条真落盘（sidecar 写真库）
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="订阅地址"]')
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, ${JSON.stringify(feedUrl)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === '添加')?.click()`)
    const feedDir = `${VAULT}/${FEED_DIR}`
    let files: string[] = []
    for (let i = 0; i < 40; i++) {
      files = fs.existsSync(feedDir) ? fs.readdirSync(feedDir) : []
      if (files.length >= 2) break
      await sleep(500)
    }
    // 单源拉取拿真错误（pullSingle toast 带原文），再判落盘
    await page.evaluate(`document.querySelector('[aria-label="拉取-${FIXTURE_HOST}"]')?.click()`)
    await sleep(2500)
    const statusTexts = await page.evaluate(`[...document.querySelectorAll('[role="status"]')].map(el => el.textContent?.slice(0, 120))`)
    const walk = (d: string): string[] => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]) : []
    const sampled = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('hub_fetch', { url: ${JSON.stringify(feedUrl)} }).then(r => ({ status: r.status, len: r.body.length, head: r.body.slice(0, 60) }))`)
    const treeProbe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('get_tree', { root: ${JSON.stringify(VAULT)}, dir: ${JSON.stringify(FEED_DIR)} }).then(r => JSON.stringify(r).slice(0, 200)).catch(e => 'ERR ' + String(e).slice(0, 120))`)
    const saveProbe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('save_note', { root: ${JSON.stringify(VAULT)}, path: ${JSON.stringify(`${FEED_DIR}/deadbeef 探针.md`)}, content: '探针', expectedHash: '' }).then(r => JSON.stringify(r).slice(0, 120)).catch(e => 'ERR ' + String(e).slice(0, 160))`)
    const settingsProbe = await page.evaluate(`window.__TAURI_INTERNALS__.invoke('get_settings', {}).then(r => JSON.stringify({ lv: r.last_vault, mode: r.mode, pages: r.pages_folder })).catch(e => 'ERR ' + String(e).slice(0, 120))`)
    const vaultBtn = await page.evaluate(`[...document.querySelectorAll('button')].map(b => b.getAttribute('aria-label') ?? '').find(l => l.includes('切换知识库') || l.includes('📚')) ?? ''`)
    const hubDiag = {
      hits,
      sampled,
      treeProbe,
      saveProbe,
      pullLogs,
      settingsProbe,
      vaultBtn,
      statusTexts,
      rows: await page.evaluate(`[...document.querySelectorAll('[aria-label="信息中心视图"] li')].map(li => li.textContent?.slice(0, 60))`),
      vaultMd: walk(VAULT).filter(p => p.endsWith('.md')).map(p => p.slice(VAULT.length)),
    }
    expect(files.length, `fixture 两条真实落盘（诊断=${JSON.stringify(hubDiag)}）`).toBeGreaterThanOrEqual(2)

    // 二拉去重：原功能回归——新增 0
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '立即拉取')?.click()`)
    const dedup = await until(page, `(() => {
      const p = [...document.querySelectorAll('[aria-label="信息中心视图"] p')].find(x => x.textContent?.includes('拉取完成'))
      return p?.textContent?.includes('新增 0 条') ? 'ok' : null
    })()`, 20000)
    expect(dedup, '二拉去重新增 0 条').toBe('ok')

    // GitHub 页签可达：选中态 + 空态 + 表单换形
    await page.evaluate(`[...document.querySelectorAll('[aria-label="信息中心页签"] [role="tab"]')].find(t => t.textContent === 'GitHub')?.click()`)
    const gh = await page.evaluate(`(() => {
      const sel = [...document.querySelectorAll('[aria-label="信息中心页签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true')
      return {
        sel: sel?.textContent,
        empty: [...document.querySelectorAll('[aria-label="信息中心视图"] p')].some(p => p.textContent?.includes('owner/repo')),
        ph: document.querySelector('[aria-label="订阅地址"]')?.getAttribute('placeholder') ?? '',
      }
    })()`)
    expect(gh.sel, 'GitHub 页签选中').toBe('GitHub')
    expect(gh.empty && gh.ph.includes('owner/repo'), 'GitHub 空态与表单换形').toBeTruthy()
    // 页签记忆：RSS 源只在 RSS 页签（GitHub 页签下清单为空）
    expect(await page.evaluate(`!!document.querySelector('[aria-label="添加GitHub源"]')`), 'GitHub 添加表单就位').toBeTruthy()

    // ---- T-113①：主页编辑卡片 popover ↑↓ tooltip + 命中区 ----
    // 主页 = 顶栏贡献区「主页」钮（HOME_CONTRIBUTION 恒在，单实例工具标签）——真用户路径直达。
    // 不能点「知识库」：语义是聚焦笔记标签（store.focusDocTab），boot 兜底已开主页.md 时
    // HomeView 永不挂载（幽灵切库修复 6adb958 后实测踩坑：按钮不出现，until 静默 null）。
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')?.click()`)
    // 按文本精确命中「编辑卡片」：页面上其他 aria-expanded 按钮（如信息中心壳页签）DOM 序在前，
    // document.querySelector 首个命中会点错开关（实测踩坑）。按钮到位必须显式断言（不再静默放行）。
    expect(await until(page, `!![...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '编辑卡片')`, 15000, 300), '主页视图挂载且编辑卡片按钮就位').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '编辑卡片')?.click()`)
    const pop = `[aria-label="卡片显隐与排序"]`
    expect(await until(page, `!!document.querySelector('${pop}')`), '编辑卡片 popover 打开').toBeTruthy()
    const arrows = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('${pop} > div')]
      return rows.map(r => {
        const b = r.querySelector('button')
        return { title: b?.getAttribute('title') ?? '', w: b?.offsetWidth ?? 0, h: b?.offsetHeight ?? 0 }
      })
    })()`)
    expect(arrows.length, '每行一对 ↑↓（取第一钮断言）').toBeGreaterThan(0)
    for (const a of arrows.slice(0, 2)) {
      expect(a.title, '↑↓ 带 tooltip').not.toBe('')
      expect(Math.min(a.w, a.h), '命中区 ≥24px').toBeGreaterThanOrEqual(24)
    }
    // ↑ 真点排序生效：第二行点上移后行首标题互换
    const order0 = await page.evaluate(`[...document.querySelectorAll('${pop} > div')].map(r => r.querySelector('span')?.textContent)`)
    await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('${pop} > div')]
      const b = rows[1]?.querySelector('button')
      if (b && !b.disabled) b.click()
    })()`)
    await sleep(400)
    const order1 = await page.evaluate(`[...document.querySelectorAll('${pop} > div')].map(r => r.querySelector('span')?.textContent)`)
    expect(order1[0], '↑ 真点击上移生效').toBe(order0[1])
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    fixtureSrv.close()
    await stopAll()
  }
})
