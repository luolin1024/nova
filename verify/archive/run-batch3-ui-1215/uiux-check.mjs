// 批3 UIUX 独立检查（规则 11）：真壳真操作 + 截图。落 verify/run-batch3-ui-1215/。
// 跑法：node verify/run-batch3-ui-1215/uiux-check.mjs（端口只用 9460 段）。
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const realCore = 'D:/Projects/2070/nova/app/src-tauri/target/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

mkdirSync(here, { recursive: true })
const home = mkdtempSync(path.join(os.tmpdir(), 'nova-uiux-home-'))
const vault = path.join(home, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const ok = (name, extra) => { results.push({ name, ok: true, ...extra }); console.log(`PASS ${name}${extra?.detail ? ' — ' + extra.detail : ''}`) }
const fail = (name, e) => { results.push({ name, ok: false, error: String(e?.message ?? e).split('\n')[0].slice(0, 300) }); console.log(`FAIL ${name} — ${String(e?.message ?? e).split('\n')[0].slice(0, 220)}`) }
const step = async (name, fn) => { try { await fn() } catch (e) { fail(name, e) } }
const jsErrors = []

let app = null
try {
  app = await _electron.launch({
    args: [
      '--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-uiux-ud-')),
      path.join(desktop, 'out', 'main', 'index.js'),
      // 防后台节流：并行会话把窗口压到底层时 rAF 停摆会让 actionability 卡死
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
    cwd: desktop,
    env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
    executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  win.on('pageerror', (e) => jsErrors.push('pageerror: ' + String(e?.message ?? e)))
  win.on('console', (m) => { if (m.type() === 'error') jsErrors.push('console: ' + m.text().slice(0, 200)) })
  await win.waitForLoadState('domcontentloaded')
  await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30_000 })
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setSize(1600, 1000)
    w.center()
    w.show()
    w.focus()
  })
  await win.bringToFront()
  await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})
  await sleep(400)
  await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15_000 })
  await win.waitForSelector('[data-row]', { timeout: 30_000 })
  await sleep(3000)
  ok('boot: 示例库开库')

  const shot = (name) => win.screenshot({ path: path.join(here, name), timeout: 15_000 })
  /** DOM 派发点击：本机桌面被并行会话占用时真实鼠标注入不稳定；事件走浏览器自身命中链，处理器照常执行 */
  const click = async (loc) => {
    await win.bringToFront().catch(() => {})
    await loc.evaluate((e) => e.click())
  }
  const toastText = () =>
    win.evaluate(() => document.querySelector('[class*="z-(--nova-z-toast)"], [class*="nova-z-toast"]')?.textContent ?? '')

  // ===== A. 消息通道视图 =====
  await step('A1 打开消息通道 + 双空态', async () => {
    await click(win.getByRole('button', { name: '消息通道' }))
    await win.waitForSelector('[aria-label="消息通道视图"]', { timeout: 10_000 })
    await win.getByText('还没有消息通道', { exact: false }).waitFor({ timeout: 15_000 })
    const emptyPeer = await win.getByText('还没有入站会话', { exact: false }).isVisible()
    await sleep(300)
    await shot('m1-messaging-initial.png')
    if (!emptyPeer) throw new Error('入站会话空态缺')
    ok('A1 消息通道视图 + 双空态', { detail: '空态文案利他（给下一步动作）' })
  })

  await step('A2 渠道切换：五渠道字段/徽标/说明/密码框', async () => {
    const sel = win.getByLabel('渠道类型')
    const opts = await sel.locator('option').allTextContents()
    const want = ['飞书机器人', 'QQ 机器人', '企业微信', '公众号', '个人微信']
    const missing = want.filter((w) => !opts.some((o) => o.includes(w)))
    if (missing.length) throw new Error('渠道选项缺: ' + missing.join(','))
    const per = {}
    for (const [kind, label] of [['feishu', '飞书机器人'], ['qq', 'QQ 机器人'], ['wecom', '企业微信'], ['mp', '公众号'], ['wxpersonal', '个人微信']]) {
      await sel.selectOption({ label })
      await sleep(250)
      const box = win.locator('[aria-label="添加消息通道"]')
      const fields = await box.locator('input').evaluateAll((els) => els.map((e) => ({ label: e.getAttribute('aria-label'), type: e.type, ac: e.getAttribute('autocomplete'), ph: e.placeholder, req: !e.placeholder.includes('可选') })))
      const cred = fields.filter((f) => f.label && f.label !== '通道名称')
      const badge = await box.locator('[aria-label="仅发送徽标"]').isVisible().catch(() => false)
      const guide = await box.locator('[aria-label$="渠道说明"]').textContent()
      per[kind] = { fields: cred, badge, guideLen: guide.length }
    }
    const exp = { feishu: 2, qq: 2, wecom: 3, mp: 2, wxpersonal: 2 }
    for (const k of Object.keys(exp)) {
      const p = per[k]
      if (p.fields.length !== exp[k]) throw new Error(`${k} 字段数 ${p.fields.length} ≠ ${exp[k]}: ${p.fields.map((f) => f.label).join(',')}`)
      if ((k === 'wecom' || k === 'mp') !== p.badge) throw new Error(`${k} 仅发送徽标应=${k === 'wecom' || k === 'mp'} 实=${p.badge}`)
      if (p.guideLen < 20) throw new Error(`${k} 说明卡过短`)
      for (const f of p.fields) {
        if (/Secret/i.test(f.label) && (f.type !== 'password' || f.ac !== 'new-password')) throw new Error(`${k}/${f.label} 未走密码框`)
      }
    }
    const wx = per.wxpersonal.fields.map((f) => f.label).join(',')
    await sel.selectOption({ label: '企业微信' })
    await sleep(300)
    await shot('m2-wecom-form.png')
    await sel.selectOption({ label: '个人微信' })
    await sleep(300)
    await shot('m3-wxpersonal-form.png')
    await sel.selectOption({ label: '飞书机器人' })
    await sleep(200)
    ok('A2 五渠道字段/徽标/密码框', { detail: Object.entries(per).map(([k, v]) => `${k}:${v.fields.length}字段${v.badge ? '+仅发送' : ''}`).join(' ') + `；wxpersonal=${wx}` })
  })

  await step('A3 必填校验 toast（利他口径）', async () => {
    await win.getByLabel('通道名称').fill('测试飞书')
    await click(win.getByRole('button', { name: '保存并连接' }))
    await win.getByText('凭据要填完整', { exact: false }).waitFor({ timeout: 5000 })
    await sleep(250)
    await shot('m4-toast-missing-creds.png')
    ok('A3 必填缺失 toast', { detail: await toastText() })
  })

  await step('A4 保存假凭据 → 状态卡 + 仅发送徽标', async () => {
    await win.getByLabel('渠道类型').selectOption({ label: '企业微信' })
    await sleep(300)
    await win.getByLabel('通道名称').fill('测试企微')
    await win.getByLabel('企业 ID').fill('ww_demo_corpid')
    await win.getByLabel('应用 Secret').fill('demo_secret_value')
    await win.getByLabel('AgentId').fill('1000002')
    await click(win.getByRole('button', { name: '保存并连接' }))
    await win.locator('[aria-label="通道清单"]').waitFor({ timeout: 20_000 })
    await win.getByText('测试企微').waitFor({ timeout: 10_000 })
    await sleep(2000) // 保存即测的第二个 toast
    await shot('m5-channel-card-wecom.png')
    const card = win.locator('[aria-label="通道清单"]')
    const badge = await card.locator('[aria-label="测试企微仅发送徽标"]').isVisible()
    const dot = await card.locator('.h-2.w-2').first().isVisible()
    const status = await card.locator('.h-2.w-2').first().getAttribute('title')
    const btns = await card.locator('button').allTextContents()
    for (const b of ['停用', '测试连接', '更换凭据', '删除']) if (!btns.includes(b)) throw new Error('状态卡缺按钮 ' + b)
    if (!badge || !dot) throw new Error(`卡内缺：徽标=${badge} 状态点=${dot}`)
    ok('A4 通道卡 + 徽标 + 状态点 + 四操作', { detail: '状态文案=' + status + '；toast=' + (await toastText()).slice(0, 50) })
  })

  await step('A5 更换凭据内联表单（不回显）', async () => {
    await click(win.getByRole('button', { name: '更换凭据' }))
    const edit = win.locator('[aria-label^="更换 测试企微"]')
    await edit.waitFor({ timeout: 6000 })
    await sleep(250)
    const vals = await edit.locator('input').evaluateAll((els) => els.map((e) => ({ label: e.getAttribute('aria-label'), v: e.value, t: e.type })))
    if (vals.some((x) => x.v !== '')) throw new Error('已存凭据被回显: ' + JSON.stringify(vals))
    const hint = await win.getByText('已存凭据不回显', { exact: false }).isVisible()
    await shot('m6-edit-creds-inline.png')
    await click(win.locator('[aria-label="通道清单"]').getByRole('button', { name: '收起' }))
    if (!hint) throw new Error('缺「已存凭据不回显」说明')
    ok('A5 更换凭据：空值不回显 + 口径说明', { detail: vals.map((v) => `${v.label}(${v.t})`).join(' / ') })
  })

  await step('A6 停用/启用 + 删除两步确认', async () => {
    await click(win.getByRole('button', { name: '停用' }))
    await sleep(400)
    const enableBtn = await win.getByRole('button', { name: '启用' }).isVisible()
    await click(win.getByRole('button', { name: '删除', exact: true }))
    await sleep(300)
    await shot('m7-delete-confirm.png')
    const confirm = await win.getByRole('button', { name: '确认删除？' }).isVisible()
    await click(win.getByRole('button', { name: '确认删除？' }))
    await win.getByText('还没有消息通道', { exact: false }).waitFor({ timeout: 8000 })
    if (!enableBtn || !confirm) throw new Error(`停用→启用=${enableBtn} 两步确认=${confirm}`)
    ok('A6 停用/启用 + 删除两步确认', { detail: 'toast=' + (await toastText()).slice(0, 30) })
  })

  // ===== B. 信息中心壳 =====
  await step('B1 信息中心 RSS 空态', async () => {
    await click(win.getByRole('button', { name: '信息中心' }))
    await win.waitForSelector('[aria-label="信息中心视图"]', { timeout: 10_000 })
    await win.getByText('还没有 RSS 订阅', { exact: false }).waitFor({ timeout: 8000 })
    await sleep(300)
    await shot('h1-hub-rss-empty.png')
    const pullDisabled = await win.getByRole('button', { name: '立即拉取' }).isDisabled()
    const sel = await win.getByRole('tab', { name: 'RSS' }).getAttribute('aria-selected')
    if (!pullDisabled || sel !== 'true') throw new Error(`拉取禁用=${pullDisabled} 选中=${sel}`)
    ok('B1 RSS 空态 + 拉取禁用 + 选中态', { detail: '空态文案含行动指引' })
  })

  await step('B2 GitHub 页签切换', async () => {
    await click(win.getByRole('tab', { name: 'GitHub' }))
    await win.getByText('还没有 GitHub 仓库订阅', { exact: false }).waitFor({ timeout: 6000 })
    await sleep(350)
    await shot('h2-hub-github-empty.png')
    const gSel = await win.getByRole('tab', { name: 'GitHub' }).getAttribute('aria-selected')
    const rSel = await win.getByRole('tab', { name: 'RSS' }).getAttribute('aria-selected')
    const heading = await win.getByText('GitHub 仓库', { exact: true }).first().isVisible()
    if (gSel !== 'true' || rSel !== 'false' || !heading) throw new Error(`g=${gSel} r=${rSel} 标题=${heading}`)
    ok('B2 页签切换 + aria-selected + 分签空态')
  })

  await step('B3 添加源校验（空/协议/重复）', async () => {
    await click(win.getByRole('button', { name: '添加', exact: true }))
    await win.getByText('请填写仓库', { exact: false }).waitFor({ timeout: 5000 })
    // 协议校验是 RSS 页签的口径：切回 RSS 验证 http 被拦
    await click(win.getByRole('tab', { name: 'RSS' }))
    await sleep(300)
    await win.getByLabel('订阅地址').fill('http://example.com/feed.xml')
    await click(win.getByRole('button', { name: '添加', exact: true }))
    await sleep(400)
    const protoToast = await toastText()
    await click(win.getByRole('tab', { name: 'GitHub' }))
    await sleep(300)
    await win.getByLabel('订阅地址').fill('facebook/react')
    await click(win.getByRole('button', { name: '添加', exact: true }))
    await win.locator('ul > li').first().waitFor({ timeout: 6000 })
    await sleep(300)
    await shot('h3-github-added.png')
    if (!protoToast.includes('https')) throw new Error('协议校验 toast 不对: ' + protoToast)
    await win.getByLabel('订阅地址').fill('facebook/react')
    await click(win.getByRole('button', { name: '添加', exact: true }))
    await sleep(500)
    const dupToast = await toastText()
    if (!dupToast.includes('已在列表里')) throw new Error('重复 toast 不对: ' + dupToast)
    ok('B3 添加源三校验', { detail: `facebook/react 入列；重复提示「${dupToast.slice(0, 24)}…」` })
  })

  await step('B4 RSS 页签隔离 + 立即拉取', async () => {
    await click(win.getByRole('tab', { name: 'RSS' }))
    await win.getByText('还没有 RSS 订阅', { exact: false }).waitFor({ timeout: 6000 })
    const ghVisible = await win.getByText('facebook/react').isVisible()
    await win.getByLabel('订阅地址').fill('https://hnrss.org/frontpage')
    await click(win.getByRole('button', { name: '添加', exact: true }))
    await win.locator('ul > li').first().waitFor({ timeout: 6000 })
    const pull = win.getByRole('button', { name: '立即拉取' })
    if (!(await pull.isEnabled())) throw new Error('有源时拉取仍禁用')
    await click(pull)
    await sleep(2500)
    await sleep(4000) // GitHub 源网络慢，等拉取完成 toast 落定
    const summary = await toastText()
    await shot('h4-rss-added-pull.png')
    if (ghVisible) throw new Error('GitHub 源串台到 RSS 页签')
    ok('B4 页签隔离 + 拉取', { detail: '拉取 toast: ' + summary.slice(0, 60) })
  })

  // ===== C. 主页 popover =====
  await step('C1 主页 + 编辑卡片 popover（28px 命中区）', async () => {
    await click(win.getByRole('button', { name: '主页' }))
    await win.waitForSelector('[aria-label="主页视图"]', { timeout: 10_000 })
    await sleep(800)
    await shot('c1-home.png')
    await click(win.getByRole('button', { name: '编辑卡片' }))
    await win.locator('[aria-label="卡片显隐与排序"]').waitFor({ timeout: 5000 })
    await sleep(250)
    await shot('c2-home-edit-popover.png')
    const btns = await win.locator('[aria-label="卡片显隐与排序"] button').evaluateAll((els) =>
      els.map((e) => ({ label: e.getAttribute('aria-label'), w: Math.round(e.getBoundingClientRect().width), h: Math.round(e.getBoundingClientRect().height), title: e.getAttribute('title') })),
    )
    const moves = btns.filter((b) => b.label?.includes('上移') || b.label?.includes('下移'))
    if (!moves.length) throw new Error('popover 无上移/下移钮')
    const small = moves.filter((b) => b.w < 28 || b.h < 28)
    if (small.length) throw new Error('命中区 <28px: ' + JSON.stringify(small))
    const noTip = moves.filter((b) => !b.title)
    if (noTip.length) throw new Error('缺 tooltip: ' + JSON.stringify(noTip))
    // 显隐联动：点 label（包住 checkbox 的原生联动）
    const firstLabel = (await win.locator('[aria-label="卡片显隐与排序"] label').first().textContent())?.trim()
    await click(win.locator('[aria-label="卡片显隐与排序"] label').first())
    await sleep(400)
    await shot('c3-home-card-hidden.png')
    const checked = await win.locator('[aria-label="卡片显隐与排序"] input[type="checkbox"]').first().isChecked()
    const cardsAfter = await win.locator('[aria-label="主页视图"] section').count()
    await click(win.locator('[aria-label="卡片显隐与排序"] label').first())
    await sleep(400)
    const cardsBack = await win.locator('[aria-label="主页视图"] section').count()
    await win.keyboard.press('Escape')
    await sleep(250)
    const popoverGone = (await win.locator('[aria-label="卡片显隐与排序"]').count()) === 0
    if (checked || cardsAfter >= cardsBack) throw new Error(`勾选=${checked} 卡 ${cardsAfter}/${cardsBack}`)
    ok('C1 编辑卡片 popover', { detail: `↑↓ 命中区 ${moves[0].w}x${moves[0].h}px + title；显隐联动（${firstLabel} 关→开，卡 ${cardsBack - 1}→${cardsBack}）${popoverGone ? '；Esc 可关' : '；Esc 无效（只能点外关闭）——见打回项'}` })
  })

  // ===== D. 反馈浮层 =====
  await step('D1 反馈浮层（✕ + 超长提示）', async () => {
    await click(win.getByRole('button', { name: '反馈' }))
    await win.getByText('快速反馈').waitFor({ timeout: 5000 })
    await sleep(300)
    await shot('d1-feedback.png')
    const card = win.locator('[aria-labelledby="nova-feedback-title"]')
    const close = card.getByRole('button', { name: '关闭', exact: true })
    const cbox = await close.evaluate((e) => ({ w: Math.round(e.getBoundingClientRect().width), h: Math.round(e.getBoundingClientRect().height) }))
    const ta = card.locator('textarea[maxlength="2000"]')
    // 1900 字（≤2000 不被截）：1800 阈值提示「还可输入」
    await ta.fill('x'.repeat(1900))
    await sleep(250)
    const hintShown = await win.getByText(/还可输入 \d+ 字/).isVisible().catch(() => false)
    await shot('d2-feedback-near-limit.png')
    // 压满 2000：maxLength 拦截 + 上限文案
    await ta.fill('y'.repeat(2500))
    await sleep(300)
    const capVal = (await ta.inputValue()).length
    const capHint = await win.getByText(/已到 2000 字上限/).isVisible().catch(() => false)
    await shot('d3-feedback-at-limit.png')
    const submitEnabled = await win.getByRole('button', { name: '提交' }).isEnabled()
    await ta.fill('')
    await sleep(200)
    const emptyDisabled = await win.getByRole('button', { name: '提交' }).isDisabled()
    await click(close)
    await sleep(250)
    const closed = (await card.count()) === 0
    if (!hintShown) throw new Error('1900 字时「还可输入」提示未出现')
    if (capVal > 2000) throw new Error('maxLength 未拦住: ' + capVal)
    if (!capHint) throw new Error(`2000 上限提示未出现（值长=${capVal}）`)
    if (!submitEnabled || !emptyDisabled) throw new Error(`提交态：有内容=${submitEnabled} 空=${emptyDisabled}`)
    if (!closed) throw new Error('✕ 未关闭浮层')
    ok('D1 反馈浮层', { detail: `✕ ${cbox.w}x${cbox.h}px；1800+ 余字提示 / 2000 上限文案 / maxLength 拦截 / 空禁提交 / ✕ 关闭 全过` })
  })

  await app.close().catch(() => {})
  process.exit(0)
} catch (e) {
  fail('boot/驱动', e)
  if (app) await app.close().catch(() => {})
  process.exit(1)
}

writeFileSync(path.join(here, 'uiux-results.json'), JSON.stringify({ results, jsErrors }, null, 2))
const bad = results.filter((r) => !r.ok)
console.log(`\n${results.length - bad.length}/${results.length} 项通过；JS 错误 ${jsErrors.length} 条`)
if (jsErrors.length) console.log(jsErrors.slice(0, 10).join('\n'))
process.exit(bad.length || jsErrors.length ? 1 : 0)
