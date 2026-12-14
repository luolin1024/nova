// 场景三十七（T-107 A2）：企业微信 / 公众号 / 个人微信三渠道真桌面可操作——
// ①渠道类型切换 → 凭据字段随渠道换面（wecom 三件 / mp 两件 / wxpersonal 桥地址）+ 说明卡与「仅发送」徽标可见；
// ②wecom/mp 凭据校验真实 HTTP 往返：NOVA_MSG_*_API env 缝指到本地假服务（壳把 env 原样传 sidecar），测试连接真打到假服务；
// ③个人微信桥真会话：bridge_url 指到本地假桥 → 测试连接成功 → 状态卡「已连接微信桥」（轮询会话在 sidecar 真跑）；
// ④开关 / 更换凭据 / 删除全链真桌面操作。
// 发送方向载荷断言在 cargo 假服务 E2E（messaging::tests::fake_services_round_trip_wecom_mp_and_bridge）已证。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { test, expect } from '@playwright/test'
import { ROOT, stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep } from './helpers'

const PORT = 9444
const MY_CORE = path.join(ROOT, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe')

/** 本地假服务（每连接一请求）：url→[状态码, JSON] 前缀匹配；命中记录进 hits */
const hits: string[] = []
function fake(handlers: Record<string, () => [number, string]>): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      hits.push(req.url ?? '')
      const h = Object.entries(handlers).find(([p]) => (req.url ?? '').includes(p))
      const [code, body] = h ? h[1]() : [404, '{}']
      res.writeHead(code, { 'content-type': 'application/json', connection: 'close' })
      res.end(body)
    })
  })
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address()
    resolve(typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '')
  })
  return promise
}

const setInput = (label: string, value: string, scope = '') => `(() => {
  const root = ${scope ? `document.querySelector('${scope}')` : 'document'}
  const el = root.querySelector('[aria-label="${label}"]')
  if (!el) return false
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(el, ${JSON.stringify(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`

/** 通道卡行内按钮：按行文本（渠道名/标签）定位行，再点行内指定按钮 */
const rowBtn = (rowText: string, btnText: string) => `(() => {
  const row = [...document.querySelectorAll('[aria-label="通道清单"] > div')].find(r => r.textContent.includes('${rowText}'))
  return [...(row?.querySelectorAll('button') ?? [])].find(b => b.textContent === '${btnText}')?.click()
})()`

const setSelect = (value: string) => `(() => {
  const el = document.querySelector('[aria-label="渠道类型"]')
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
  set.call(el, ${JSON.stringify(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
})()`

test('s37 消息通道 A2：三渠道表单/说明卡/测试连接/桥会话真桌面', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s37')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHomeConfig(home, VAULT)

  // 假服务先起（端口进 env 缝与桥地址）
  const wecomApi = await fake({
    '/gettoken': () => [200, JSON.stringify({ access_token: 'wtok', expires_in: 7200 })],
    '/message/send': () => [200, JSON.stringify({ errcode: 0, errmsg: 'ok' })],
  })
  const mpApi = await fake({
    '/token': () => [200, JSON.stringify({ access_token: 'mtok', expires_in: 7200 })],
    '/message/custom/send': () => [200, JSON.stringify({ errcode: 0, errmsg: 'ok' })],
  })
  const bridge = await fake({
    '/ping': () => [200, JSON.stringify({ ok: true })],
    '/messages': () => [200, JSON.stringify({ messages: [] })],
    '/send': () => [200, JSON.stringify({ ok: true })],
  })

  const app = await launchApp(PORT, home, userdata, {
    NOVA_CORE_CMD: MY_CORE, // 本工作树新 sidecar（常驻 QA exe 是 A1 旧面）
    NOVA_MSG_WECOM_API: wecomApi,
    NOVA_MSG_MP_API: mpApi,
  })
  const page = app.page
  const logs: string[] = []
  page.on('console', m => logs.push(m.text().slice(0, 200)))
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- 消息通道入口 ----
    await page.evaluate(`document.querySelector('[aria-label="消息通道"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="消息通道视图"]')`), '消息通道视图打开').toBeTruthy()

    // ---- ①字段随渠道换面 + 说明卡/徽标 ----
    await page.evaluate(setSelect('wecom'))
    const wecomForm = await page.evaluate(`(() => ({
      corpid: !!document.querySelector('[aria-label="企业 ID"]'),
      secret: !!document.querySelector('[aria-label="应用 Secret"]'),
      agentid: !!document.querySelector('[aria-label="AgentId"]'),
      badge: !!document.querySelector('[aria-label="仅发送徽标"]'),
      guide: [...document.querySelectorAll('[aria-label="wecom渠道说明"] p')].map(p => p.textContent).join(''),
    }))()`)
    expect(wecomForm.corpid && wecomForm.secret && wecomForm.agentid, '企业微信三件字段').toBeTruthy()
    expect(wecomForm.badge, '仅发送徽标可见').toBeTruthy()
    expect(wecomForm.guide).toContain('仅发送')

    await page.evaluate(setSelect('mp'))
    const mpForm = await page.evaluate(`(() => ({
      appid: !!document.querySelector('[aria-label="AppID"]'),
      badge: !!document.querySelector('[aria-label="仅发送徽标"]'),
      guide: [...document.querySelectorAll('[aria-label="mp渠道说明"] p')].map(p => p.textContent).join(''),
    }))()`)
    expect(mpForm.appid, '公众号两件字段').toBeTruthy()
    expect(mpForm.badge, '公众号仅发送徽标').toBeTruthy()
    expect(mpForm.guide).toContain('48')

    await page.evaluate(setSelect('wxpersonal'))
    const wxForm = await page.evaluate(`(() => ({
      bridge: !!document.querySelector('[aria-label="桥地址"]'),
      token: !!document.querySelector('[aria-label="Token（可选）"]'),
      badge: !!document.querySelector('[aria-label="仅发送徽标"]'),
      guide: [...document.querySelectorAll('[aria-label="wxpersonal渠道说明"] p')].map(p => p.textContent).join(''),
    }))()`)
    expect(wxForm.bridge && wxForm.token, '个人微信桥地址 + 可选 Token').toBeTruthy()
    expect(wxForm.badge, '个人微信不打仅发送徽标').toBeFalsy()
    expect(wxForm.guide).toContain('桥')

    // ---- ②企业微信：保存（必填校验 → 真保存）→ 状态卡仅发送驻留 → 测试连接真打假服务 ----
    await page.evaluate(setSelect('wecom'))
    await page.evaluate(setInput('企业 ID', 'corp1'))
    await page.evaluate(setInput('应用 Secret', 'sec'))
    await page.evaluate(setInput('AgentId', '1000002'))
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === '保存并连接')?.click()`)
    const ok = await until(page, `[...document.querySelectorAll('button')].some(b => b.textContent === '测试连接') && document.querySelectorAll('[aria-label="通道清单"] [aria-label$="仅发送徽标"]').length === 1`, 20000)
    if (!ok) {
      const dump = await page.evaluate(`(() => ({
        toasts: [...document.querySelectorAll('div')].map(d => d.textContent).filter(t => t && (t.includes('失败') || t.includes('缺') || t.includes('保存') || t.includes('连接'))).slice(-6),
        forms: [...document.querySelectorAll('input')].map(i => i.getAttribute('aria-label')),
        listHtml: document.querySelector('[aria-label="添加消息通道"]')?.textContent?.slice(0, 400) ?? '',
      }))()`)
      console.log('S37-DUMP', JSON.stringify({ dump, logs: logs.slice(-10) }))
    }
    expect(ok, '企业微信通道卡出现（带仅发送徽标）').toBeTruthy()
    expect(await until(page, `document.body.textContent.includes('仅发送：回复可送达')`, 15000), '仅发送驻留状态上报').toBeTruthy()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === '测试连接')?.click()`)
    expect(await until(page, `document.body.textContent.includes('连接成功')`, 20000), '测试连接真往返假服务（env 缝）').toBeTruthy()

    // ---- ③个人微信桥：桥地址保存 → 真会话轮询 → 状态「已连接微信桥」→ 测试连接 ----
    await page.evaluate(setSelect('wxpersonal'))
    await page.evaluate(setInput('桥地址', bridge))
    await page.evaluate(setInput('Token（可选）', 'bridge-tok'))
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === '保存并连接')?.click()`)
    expect(await until(page, `(async () => (await window.__TAURI_INTERNALS__.invoke('msg_channels', {}).then(r => r.channels.find(c => c.kind === 'wxpersonal').status, e => 'ERR')).includes('已连接微信桥'))()`, 20000), '桥会话真跑（ping + 轮询）').toBeTruthy()
    await page.evaluate(rowBtn('个人微信', '测试连接'))
    expect(await until(page, `[...document.querySelectorAll('div')].filter(d => d.textContent === '「个人微信」连接成功').length > 0`, 20000), '桥测试连接成功').toBeTruthy()

    // ---- ④开关 / 更换凭据 / 删除（都定位到个人微信行，避开企业微信行同款按钮）----
    await page.evaluate(rowBtn('个人微信', '停用'))
    expect(await until(page, `document.body.textContent.includes('已停用')`, 15000), '停用状态生效').toBeTruthy()
    await page.evaluate(rowBtn('个人微信', '启用'))
    // 状态卡快照在操作回包里（连接态由线程稍后上报），会话真跑与否探 sidecar 权威投影
    const wxStatusExpr = `(async () => (await window.__TAURI_INTERNALS__.invoke('msg_channels', {}).then(r => r.channels.find(c => c.kind === 'wxpersonal').status).catch(() => 'ERR')).includes('已连接微信桥'))()`
    expect(await until(page, wxStatusExpr, 20000), '重新启用 → 桥会话重建（sidecar 投影）').toBeTruthy()

    const EDIT_PANEL = '[aria-label="更换 个人微信 的凭据"]'
    await page.evaluate(rowBtn('个人微信', '更换凭据'))
    const editFields = await page.evaluate(`(() => {
      const panel = document.querySelector('${EDIT_PANEL}')
      return {
        bridge: !!panel?.querySelector('[aria-label="桥地址"]'),
        token: !!panel?.querySelector('[aria-label="Token（可选）"]'),
      }
    })()`)
    expect(editFields.bridge && editFields.token, '更换凭据面板按渠道出字段').toBeTruthy()
    await page.evaluate(setInput('桥地址', bridge, EDIT_PANEL))
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === '保存')?.click()`)
    expect(await until(page, `document.body.textContent.includes('凭据已更新')`, 15000), '凭据更新面').toBeTruthy()

    // 假服务命中面：wecom gettoken（保存即测 + 手动测试）、桥 ping（每次会话/测试各一次）、
    // 桥 messages（2s 节拍轮询——先让最后一次会话静默跑满两拍再断言）
    await sleep(5200)
    expect(hits.some(h => h.includes('/gettoken')), 'wecom gettoken 命中（token 缓存复用，只签发一次）').toBeTruthy()
    expect(hits.filter(h => h.includes('/ping')).length, '桥 ping：初始会话 + 测试连接 + 重启后 ≥3 次').toBeGreaterThanOrEqual(3)
    expect(hits.filter(h => h.includes('/messages')).length, '桥轮询节拍（≥2 拍）').toBeGreaterThanOrEqual(2)

    // 截图存证
    fs.mkdirSync(`${ROOT}/verify/run-msga2-1215/shots`, { recursive: true })
    await page.screenshot({ path: `${ROOT}/verify/run-msga2-1215/shots/s37-channels.png` })
  } finally {
    await stopAll()
  }
})
